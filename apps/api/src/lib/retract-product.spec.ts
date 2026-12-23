import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LICENSE_END_REASONS, licensePlanSnapshot } from '@aeci/shared/entitlements';
import { describe, expect, it } from 'vitest';

import { isAbortError } from '../db/batch';
import { recomputeSql } from '../../scripts/reconcile-product-counts';
import {
  PRODUCT_FRESHNESS_STAMP_SQL as CONSUMER_PRODUCT_STAMP,
  VENDOR_FRESHNESS_STAMP_SQL as CONSUMER_VENDOR_STAMP,
  // @ts-expect-error — plain-ESM ops module, deliberately untyped.
} from '../../../../scripts/ops/2026-09-retraction-consumer/derived-repair.mjs';
import { makeTestDb, type TestDb } from '../test/d1';
import { catalogDdl, foreignKeyCheck, withoutForeignKeys } from '../test/pg-catalog';

import {
  buildCacheTagsForProduct,
  buildDeleteStatements,
  buildEdgeScopeSql,
  buildFootprintSql,
  ddlHasAuditVendorColumns,
  ddlHasVendorHeldColumns,
  RETRACT_VENDOR_HELD_TOKEN,
  tableDdlOrThrow,
  isVendorHeldAbort,
  VENDOR_HELD_ABORT_MESSAGE,
  ddlHasPageViewPairColumns,
  buildProductLookupSql,
  classifyRetraction,
  DELETE_EVIDENCED_PAIRS_FLAG,
  escapeSqlLiteral,
  type ProductDeleteArgs,
  formatFootprintReport,
  parseFootprint,
  VENDOR_LINKS_TABLE_SQL,
  vendorReachStampSql,
  VENDOR_FRESHNESS_STAMP_SQL,
  PRODUCT_FRESHNESS_STAMP_SQL,
  parseEdgeScope,
  type EdgeScopeRow,
  REVIEW_RESPONSES_TABLE_SQL,
  LICENSES_TABLE_SQL,
  PRODUCT_DATA_OBJECTS_TABLE_SQL,
  LICENSE_AUDIT_ENTITY_TYPE,
  LICENSE_UNASSIGNED_ACTION,
  type ProductRow,
  type RawFootprintRow,
  type RetractFootprint,
  THREAD_AUDIT_ENTITY_TYPE,
  THREAD_CLOSED_ACTION,
  THREAD_CLOSED_NOTIFICATION_ID,
  THREAD_CLOSED_NOTIFICATION_KIND,
  NOTIFICATION_SENT_ACTION,
} from './retract-product';
import { ALGOLIA_WATERMARK_KEY } from './algolia-sync';
import { LICENSE_ACTION, LICENSE_ENTITY_TYPE } from './license';
import {
  THREAD_CLOSED_ACTION as LIFECYCLE_THREAD_CLOSED_ACTION,
  THREAD_CLOSED_NOTIFICATION_ID as LIFECYCLE_THREAD_CLOSED_NOTIFICATION_ID,
  THREAD_ENTITY_TYPE as LIFECYCLE_THREAD_ENTITY_TYPE,
} from './claim-thread-lifecycle';
import { NOTIFICATION_SENT_ACTION as LEDGER_ACTION } from './attestation-notify';
import { THREAD_CLOSED_NOTIFICATION_KIND as LIFECYCLE_NOTICE_KIND } from './thread-notification';

const RAW_EMPTY: RawFootprintRow = {
  connector_catalogs: 0,
  stub_mappings: 0,
  integrations: 0,
  powered_by: 0,
  evidenced_pairs: 0,
  evidenced_pairs_as_connector: 0,
  evidenced_pairs_as_a: 0,
  evidenced_pairs_as_b: 0,
  claims: 0,
  attestations: 0,
  field_challenges: 0,
  reviews: 0,
  product_versions: 0,
  page_views: 1,
  product_vendors: 0,
  product_categories: 2,
  product_audiences: 0,
  product_phases: 0,
  product_trades: 0,
  product_extensions: 0,
  category_slugs: 'document-management,collaboration',
  audience_slugs: null,
  phase_slugs: null,
  trade_slugs: null,
  evidenced_pair_slugs: null,
};

const PRODUCT: ProductRow = {
  id: '226817bb-25d1-4d10-90fa-f346638df821',
  slug: 'box-2',
  name: 'Box',
  promotion_status: 'promoted',
};

describe('escapeSqlLiteral', () => {
  it("doubles single quotes so a value can't break the literal", () => {
    expect(escapeSqlLiteral("O'Brien")).toBe("O''Brien");
    expect(escapeSqlLiteral('box-2')).toBe('box-2');
  });
});

describe('buildProductLookupSql', () => {
  it('matches by slug', () => {
    expect(buildProductLookupSql({ slug: 'box-2' })).toContain(`"slug" = 'box-2'`);
  });
  it('matches by id and escapes it', () => {
    expect(buildProductLookupSql({ id: "x'y" })).toContain(`"id" = 'x''y'`);
  });
});

describe('buildFootprintSql', () => {
  it('escapes the id and counts every referencing table', () => {
    const sql = buildFootprintSql("a'b");
    expect(sql).toContain(`'a''b'`);
    for (const t of [
      '"integrations"',
      '"claims"',
      '"reviews"',
      '"page_views"',
      '"product_vendors"',
      '"product_categories"',
      '"product_audiences"',
      '"product_phases"',
      '"product_extensions"',
      '"product_trades"',
      '"product_data_objects"',
      '"product_versions"',
      '"connector_evidenced_pairs"',
      '"connector_catalogs"',
      '"connector_stub_mappings"',
      '"integration_field_challenges"',
      '"review_responses"',
      '"attestations"',
      'powered_by_product_id',
      'host_product_id',
      'connector_product_id',
    ]) {
      expect(sql).toContain(t);
    }
  });
});

describe('parseFootprint', () => {
  it('splits group_concat slugs and treats null as empty', () => {
    const fp = parseFootprint(RAW_EMPTY);
    expect(fp.categorySlugs).toEqual(['document-management', 'collaboration']);
    expect(fp.audienceSlugs).toEqual([]);
    expect(fp.phaseSlugs).toEqual([]);
    expect(fp.pageViews).toBe(1);
    expect(fp.productCategories).toBe(2);
  });
});

describe('classifyRetraction', () => {
  it('treats a stub with no integrations/reviews as safe (join links + page_views are cosmetic)', () => {
    const c = classifyRetraction(parseFootprint(RAW_EMPTY));
    expect(c.safe).toBe(true);
    expect(c.blockers).toEqual([]);
  });

  it('flags integrations, powered_by, reviews and versions as --force blockers', () => {
    const fp: RetractFootprint = {
      ...parseFootprint(RAW_EMPTY),
      integrations: 3,
      poweredBy: 1,
      reviews: 2,
      productVersions: 5,
    };
    const c = classifyRetraction(fp);
    expect(c.safe).toBe(false);
    expect(c.refusals).toEqual([]);
    expect(c.evidencedPairRefusal).toBeNull();
    expect(c.blockers).toHaveLength(4);
    const text = c.blockers.join(' ');
    expect(text).toContain('3 integration(s)');
    expect(text).toContain('powered_by');
    expect(text).toContain('2 review(s)');
    expect(text).toContain('5 product version(s)');
  });

  const WITH_PAIRS: RetractFootprint = {
    ...parseFootprint(RAW_EMPTY),
    evidencedPairs: 4,
    evidencedPairsAsConnector: 3,
    evidencedPairsAsA: 1,
    evidencedPairsAsB: 0,
  };

  it('refuses any evidenced pair without --delete-evidenced-pairs, and names each role', () => {
    const c = classifyRetraction(WITH_PAIRS);
    expect(c.safe).toBe(false);
    expect(c.blockers).toEqual([]);
    expect(c.evidencedPairRefusal).toBe(
      '4 connector-evidenced pair(s): 3 as connector, 1 as endpoint A, 0 as endpoint B',
    );
    expect(DELETE_EVIDENCED_PAIRS_FLAG).toBe('--delete-evidenced-pairs');
  });

  it('does not treat pairs as a --force blocker, so --force alone never clears them', () => {
    // The CLI clears `blockers` with --force. Pairs must not be in that list.
    expect(classifyRetraction(WITH_PAIRS).blockers).toEqual([]);
    expect(
      classifyRetraction({ ...WITH_PAIRS, integrations: 1 }).evidencedPairRefusal,
    ).not.toBeNull();
  });

  it('clears the pair refusal only when the flag is passed', () => {
    const c = classifyRetraction(WITH_PAIRS, { deleteEvidencedPairs: true });
    expect(c.evidencedPairRefusal).toBeNull();
    expect(c.safe).toBe(true);
  });

  it('refuses a connector catalogue or stub mapping as a refusal, not a blocker', () => {
    const c = classifyRetraction({
      ...parseFootprint(RAW_EMPTY),
      connectorCatalogs: 1,
      stubMappings: 2,
    });
    expect(c.safe).toBe(false);
    expect(c.blockers).toEqual([]);
    expect(c.refusals).toHaveLength(2);
    expect(c.refusals.join(' ')).toContain('connector catalogue');
    expect(c.refusals.join(' ')).toContain('stub mapping');
  });
});

const NOW = '2026-09-21T12:00:00.000Z';

function deleteArgs(overrides: Partial<ProductDeleteArgs> = {}): ProductDeleteArgs {
  return {
    product: PRODUCT,
    footprint: parseFootprint(RAW_EMPTY),
    auditId: 'audit-0001',
    now: NOW,
    ...overrides,
  };
}

describe('buildDeleteStatements', () => {
  const stmts = buildDeleteStatements(deleteArgs({ deleteEvidencedPairs: true }));
  const idx = (needle: string) => stmts.findIndex((s) => s.includes(needle));

  it('orders children before parents and ends with the product row', () => {
    expect(idx('DELETE FROM "attestations"')).toBeLessThan(idx('DELETE FROM "claims"'));
    expect(idx('DELETE FROM "claims"')).toBeLessThan(idx('DELETE FROM "integrations"'));
    expect(idx('DELETE FROM "claims"')).toBeLessThan(
      idx('DELETE FROM "connector_evidenced_pairs"'),
    );
    expect(idx('DELETE FROM "integration_field_challenges"')).toBeLessThan(
      idx('DELETE FROM "integrations"'),
    );
    expect(idx('"introduced_version_id" = NULL')).toBeLessThan(
      idx('DELETE FROM "product_versions"'),
    );
    expect(idx('"page_views"')).toBeLessThan(idx('DELETE FROM "products"'));
    expect(stmts.at(-1)).toContain('DELETE FROM "products"');
  });

  it('writes every per-row tombstone BEFORE the rows it reads are deleted', () => {
    const pairs: Array<[string, string]> = [
      [
        "'integration.deleted', 'integration', \"id\", jsonb_build_object('table', 'integrations'::text",
        'DELETE FROM "integrations"',
      ],
      [
        "jsonb_build_object('table', 'connector_evidenced_pairs'::text",
        'DELETE FROM "connector_evidenced_pairs"',
      ],
      ["'integration.updated'", 'UPDATE "integrations" SET "powered_by_product_id" = NULL'],
      ["'review.deleted'", 'DELETE FROM "reviews"'],
      ["'product_version.deleted'", 'DELETE FROM "product_versions"'],
      ["'product.deleted'", 'DELETE FROM "products"'],
    ];
    for (const [tombstone, mutation] of pairs) {
      expect(idx(tombstone), tombstone).toBeGreaterThanOrEqual(0);
      expect(idx(tombstone), tombstone).toBeLessThan(idx(mutation));
    }
    // And every one of them precedes the first delete, so none can read a row a
    // sibling delete already removed.
    const lastTombstone = Math.max(
      ...stmts.map((s, i) =>
        s.startsWith('INSERT INTO "audit_log"') && !s.includes("'product.deleted'") ? i : -1,
      ),
    );
    expect(lastTombstone).toBeLessThan(idx('DELETE FROM "attestations"'));
  });

  it('detaches page_views rather than deleting them (log-class)', () => {
    expect(stmts.some((s) => s.startsWith('DELETE FROM "page_views"'))).toBe(false);
    expect(stmts).toContain(
      `UPDATE "page_views" SET "product_id" = NULL WHERE "product_id" = '${PRODUCT.id}';`,
    );
  });

  it('detaches each pair side on its own, before the product DELETE (AECI-929)', () => {
    for (const col of ['pair_product_a_id', 'pair_product_b_id']) {
      const stmt = `UPDATE "page_views" SET "${col}" = NULL WHERE "${col}" = '${PRODUCT.id}';`;
      expect(stmts).toContain(stmt);
      expect(stmts.indexOf(stmt)).toBeLessThan(idx('DELETE FROM "products"'));
    }
  });

  it('NULLs the powered_by no-action ref rather than blocking on it', () => {
    expect(stmts.find((s) => s.startsWith('UPDATE "integrations"'))).toContain(
      'SET "powered_by_product_id" = NULL',
    );
  });

  it('deletes product_trades explicitly (the facet the old list relied on cascade for)', () => {
    expect(idx('DELETE FROM "product_trades"')).toBeGreaterThanOrEqual(0);
  });

  // AECI-2343 (`STAGE_1_5_SPEC.md` §14.3, §14.4): a retracted product loses every
  // relation of every kind, so the `product_extensions` delete stays unscoped, and its
  // data list goes too, before the product row.
  it('deletes product_data_objects and every product_extensions kind before the product', () => {
    expect(idx('DELETE FROM "product_data_objects"')).toBeGreaterThanOrEqual(0);
    expect(idx('DELETE FROM "product_data_objects"')).toBeLessThan(idx('DELETE FROM "products"'));
    const ext = stmts.find((s) => s.startsWith('DELETE FROM "product_extensions"'));
    expect(ext).toBeDefined();
    expect(ext).not.toContain('"kind"');
  });

  it('guards the product delete and its tombstone on the connector-catalogue refusals', () => {
    for (const s of [stmts.at(-1)!, stmts.at(-2)!]) {
      expect(s).toContain('NOT EXISTS (SELECT 1 FROM "connector_catalogs"');
      expect(s).toContain('NOT EXISTS (SELECT 1 FROM "connector_stub_mappings"');
    }
  });

  it('without the flag, carries no pair delete and guards the product DELETE on pairs', () => {
    const plain = buildDeleteStatements(deleteArgs());
    expect(plain.some((s) => s.startsWith('DELETE FROM "connector_evidenced_pairs"'))).toBe(false);
    expect(plain.some((s) => s.includes("'connector_evidenced_pairs', 'row'"))).toBe(false);
    expect(plain.find((s) => s.startsWith('DELETE FROM "claims"'))).not.toContain(
      'connector_evidenced_pair_id',
    );
    for (const s of [plain.at(-1)!, plain.at(-2)!])
      expect(s).toContain('AND NOT EXISTS (SELECT "id" FROM "connector_evidenced_pairs"');
  });

  it('escapes the id in every statement', () => {
    const odd = buildDeleteStatements(deleteArgs({ product: { ...PRODUCT, id: "a'b" } }));
    for (const s of odd) expect(s).toContain(`'a''b'`);
  });
});

// ─── The plan, executed against the migrated schema ──────────────────────────

const P = 'prod-retract';
const Q = 'prod-other';
const R = 'prod-third';
const C = 'prod-connector';
const TS = "'2026-09-01T00:00:00.000Z'";

/** Stands in for a tier before migration 0044: the two vendor-held columns it added to
 *  `integrations` are gone. The harness clones a fresh database for the next test. */
const DROP_0044 =
  'ALTER TABLE integrations DROP COLUMN claimed_at CASCADE, DROP COLUMN origin CASCADE';

async function seed(t: TestDb): Promise<void> {
  const run = async (sql: string) => await t.exec(sql);
  for (const [id, slug] of [
    [P, 'retract-me'],
    [Q, 'other'],
    [R, 'third'],
    [C, 'connector'],
  ])
    await run(
      `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ('${id}', '${slug}', '${slug}', ${TS}, ${TS});`,
    );
  await run(
    `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v1', 'v1', 'V1', ${TS}, ${TS});`,
  );
  await run(
    `INSERT INTO taxonomy_data_objects (id, slug, name, created_at, updated_at) VALUES ('do1', 'rfis', 'RFIs', ${TS}, ${TS});`,
  );
  await run(
    `INSERT INTO taxonomy_categories (id, slug, name, created_at, updated_at) VALUES ('cat1', 'cat-one', 'Cat', ${TS}, ${TS});`,
  );
  // Endpoint integration P → Q, with a claim, an attestation and a field contest.
  await run(
    `INSERT INTO integrations (id, source_product_id, target_product_id, created_at, updated_at) VALUES ('i1', '${P}', '${Q}', ${TS}, ${TS});`,
  );
  await run(
    `INSERT INTO claims (id, integration_id, data_object_id, direction, created_at, updated_at) VALUES ('cl1', 'i1', 'do1', 'a_to_b', ${TS}, ${TS});`,
  );
  await run(
    `INSERT INTO attestations (id, claim_id, source, created_at, updated_at) VALUES ('at1', 'cl1', 'aeci', ${TS}, ${TS});`,
  );
  await run(
    `INSERT INTO integration_field_challenges (id, integration_id, field, reason, submitter_vendor_id, routed_to, created_at, updated_at) VALUES ('fc1', 'i1', 'name', 'r', 'v1', 'aeci', ${TS}, ${TS});`,
  );
  // AECI-1007: one endpoint vendor's own listing link on i1, where the table exists
  // (the pre-0044 and pre-0045 cases below seed an older schema).
  if (await t.get(VENDOR_LINKS_TABLE_SQL)) {
    await run(
      `INSERT INTO integration_vendor_links (id, integration_id, product_id, kind, url, vendor_id, created_at, updated_at) VALUES ('vl1', 'i1', '${Q}', 'listing', 'https://example.com/l', 'v1', ${TS}, ${TS});`,
    );
  }
  // Q → R powered by P: survives, detached.
  await run(
    `INSERT INTO integrations (id, source_product_id, target_product_id, powered_by_product_id, created_at, updated_at) VALUES ('i2', '${Q}', '${R}', '${P}', ${TS}, ${TS});`,
  );
  // AECI-1007: a link that still names P on i2, a row P does not sit on (left by an
  // endpoint re-point). `product_id` has no FK, so only the plan can clear it.
  if (await t.get(VENDOR_LINKS_TABLE_SQL)) {
    await run(
      `INSERT INTO integration_vendor_links (id, integration_id, product_id, kind, url, vendor_id, created_at, updated_at) VALUES ('vl2', 'i2', '${P}', 'docs', 'https://example.com/d', 'v1', ${TS}, ${TS});`,
    );
  }
  // Evidenced pair with P as endpoint A (A < B by id order: 'prod-other' < 'prod-retract').
  await run(
    `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, created_at, updated_at) VALUES ('ep1', '${C}', '${Q}', '${P}', ${TS}, ${TS});`,
  );
  await run(
    `INSERT INTO claims (id, connector_evidenced_pair_id, data_object_id, direction, created_at, updated_at) VALUES ('cl2', 'ep1', 'do1', 'both', ${TS}, ${TS});`,
  );
  // Content, versions, traffic, facets.
  await run(
    `INSERT INTO reviews (id, product_id, rating_overall, rating_onboarding, title, body, created_at, updated_at) VALUES ('rv1', '${P}', 4, 4, 't', 'private body text', ${TS}, ${TS});`,
  );
  // AECI-1175: a vendor reply on rv1, where the table exists (older-schema cases
  // below seed a database without migration 0058).
  if (await t.get(REVIEW_RESPONSES_TABLE_SQL)) {
    await run(
      `INSERT INTO review_responses (id, review_id, vendor_id, body, status, created_at, updated_at) VALUES ('rr1', 'rv1', 'v1', 'private reply text', 'published', ${TS}, ${TS});`,
    );
  }
  await run(
    `INSERT INTO product_versions (id, product_id, label, sort_key, created_at, updated_at) VALUES ('pv1', '${P}', 'v1', 1, ${TS}, ${TS});`,
  );
  await run(
    `INSERT INTO page_views (path, concrete_path, product_id, created_at) VALUES ('/products/:slug', '/products/pg1', '${P}', ${TS});`,
  );
  await run(
    `INSERT INTO product_categories (product_id, category_id, created_at) VALUES ('${P}', 'cat1', ${TS});`,
  );
  // AECI-929: a pair-page view of P and Q, where the columns exist. Canonical order
  // puts the lower id first ('prod-other' < 'prod-retract'), so P sits on side B.
  if (await hasPageViewPairColumns(t)) {
    await run(
      `INSERT INTO page_views (path, concrete_path, pair_product_a_id, pair_product_b_id, created_at) VALUES ('/products/:contextSlug/integrations/:otherSlug', '/products/retract-me/integrations/other', '${Q}', '${P}', ${TS});`,
    );
  }
}

/** AECI-929: does this harness carry migration 0067's `page_views` pair columns?
 *  The older-schema cases below seed a database without them. */
async function hasPageViewPairColumns(t: TestDb): Promise<boolean> {
  return ddlHasPageViewPairColumns(await catalogDdl(t, 'page_views'));
}

async function footprintOf(t: TestDb, id: string): Promise<RetractFootprint> {
  return parseFootprint((await t.get(buildFootprintSql(id))) as RawFootprintRow);
}

async function apply(t: TestDb, statements: string[]): Promise<void> {
  await t.transaction(async () => {
    for (const s of statements) await t.exec(s);
  });
}

type AuditRow = {
  id: string;
  actor_type: string;
  action: string;
  entity_type: string;
  entity_id: string;
  before_state: string;
  metadata: string;
  created_at: string;
};

describe('a tier without migration 0045 (AECI-1007)', () => {
  it('never names integration_vendor_links when the probe says the table is absent', () => {
    const product = { id: P, slug: 'retract-me', name: 'retract-me', promotion_status: 'promoted' };
    const footprint = parseFootprint(RAW_EMPTY);
    const without = buildDeleteStatements({
      product,
      footprint,
      auditId: 'a',
      now: NOW,
      vendorLinksTable: false,
    }).join('\n');
    expect(without).not.toContain('integration_vendor_links');
    expect(buildFootprintSql(P, { vendorLinksTable: false })).not.toContain(
      'integration_vendor_links',
    );
    // HEAD's schema has the table, so the default plan deletes from it.
    expect(
      buildDeleteStatements({ product, footprint, auditId: 'a', now: NOW }).join('\n'),
    ).toContain('DELETE FROM "integration_vendor_links"');
  });
});

describe('a tier without migration 0058 (AECI-1175)', () => {
  it('never names review_responses when the probe says the table is absent', () => {
    const product = { id: P, slug: 'retract-me', name: 'retract-me', promotion_status: 'promoted' };
    const footprint = parseFootprint(RAW_EMPTY);
    const without = buildDeleteStatements({
      product,
      footprint,
      auditId: 'a',
      now: NOW,
      reviewResponsesTable: false,
    }).join('\n');
    // As a table: the product tombstone's JSON still carries a `review_responses: 0` key.
    expect(without).not.toContain('FROM "review_responses"');
    expect(buildFootprintSql(P, { reviewResponsesTable: false })).not.toContain(
      'FROM "review_responses"',
    );
    // HEAD's schema has the table, so the default plan deletes from it, before reviews.
    const plan = buildDeleteStatements({ product, footprint, auditId: 'a', now: NOW });
    const replies = plan.findIndex((x) => x.startsWith('DELETE FROM "review_responses"'));
    const reviewsDel = plan.findIndex((x) => x.startsWith('DELETE FROM "reviews"'));
    expect(replies).toBeGreaterThan(-1);
    expect(replies).toBeLessThan(reviewsDel);
  });
});

describe('a tier without migration 0067 (AECI-929)', () => {
  it('never names the pair columns when the probe says they are absent', async () => {
    const product = { id: P, slug: 'retract-me', name: 'retract-me', promotion_status: 'promoted' };
    const footprint = parseFootprint(RAW_EMPTY);
    expect(footprint.pageViewPairs).toBe(0);
    const without = buildDeleteStatements({
      product,
      footprint,
      auditId: 'a',
      now: NOW,
      pageViewPairColumns: false,
    }).join('\n');
    expect(without).not.toContain('pair_product_');
    expect(buildFootprintSql(P, { pageViewPairColumns: false })).not.toContain('pair_product_');
    // The probe reads the real DDL either side of the migration.
    // A tier before 0067: the pair columns dropped. The next makeTestDb clones afresh.
    const before = await makeTestDb();
    await before.exec(
      'ALTER TABLE page_views DROP COLUMN pair_product_a_id CASCADE, DROP COLUMN pair_product_b_id CASCADE',
    );
    expect(await hasPageViewPairColumns(before)).toBe(false);
    before.dispose();
    const after = await makeTestDb();
    expect(await hasPageViewPairColumns(after)).toBe(true);
    after.dispose();
  });
});

describe('buildDeleteStatements against the migrated schema', () => {
  it('reads a footprint that counts every relation it will touch', async () => {
    const t = await makeTestDb();
    await seed(t);
    const fp = await footprintOf(t, P);
    expect(fp).toMatchObject({
      integrations: 1,
      poweredBy: 1,
      evidencedPairs: 1,
      evidencedPairsAsConnector: 0,
      evidencedPairsAsA: 0,
      evidencedPairsAsB: 1,
      claims: 2,
      attestations: 1,
      fieldChallenges: 1,
      // vl1 on the endpoint row i1, plus vl2 naming P on i2.
      vendorLinks: 2,
      reviews: 1,
      reviewResponses: 1,
      productVersions: 1,
      pageViews: 1,
      pageViewPairs: 1,
      productCategories: 1,
      connectorCatalogs: 0,
      stubMappings: 0,
    });
    t.dispose();
  });

  it('removes the product with FKs on and writes one tombstone per removed domain row', async () => {
    const t = await makeTestDb();
    await seed(t);
    const product = { id: P, slug: 'retract-me', name: 'retract-me', promotion_status: 'promoted' };
    await apply(
      t,
      buildDeleteStatements({
        product,
        footprint: await footprintOf(t, P),
        auditId: 'audit-product',
        now: NOW,
        operator: 'ops@example.com',
        force: true,
        deleteEvidencedPairs: true,
      }),
    );

    const count = async (sql: string) => ((await t.get(sql)) as { n: number }).n;
    expect(await count(`SELECT count(*) AS n FROM products WHERE id = '${P}'`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM integrations WHERE id = 'i1'`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM connector_evidenced_pairs`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM claims`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM attestations`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM integration_field_challenges`)).toBe(0);
    // Both: vl1 went with i1, and vl2 (naming P on the surviving i2) by product_id.
    expect(await count(`SELECT count(*) AS n FROM integration_vendor_links`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM reviews`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM review_responses`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM product_versions`)).toBe(0);
    // Survivors: the powered_by edge (detached) and the page view (detached).
    expect(
      await t.get(`SELECT powered_by_product_id AS v FROM integrations WHERE id = 'i2'`),
    ).toEqual({ v: null });
    expect(
      await t.get(`SELECT product_id AS v FROM page_views WHERE concrete_path = '/products/pg1'`),
    ).toEqual({ v: null });
    // AECI-929: the pair view survives with only P's side NULLed, so Q keeps it.
    expect(
      await t.get(
        `SELECT pair_product_a_id AS a, pair_product_b_id AS b FROM page_views WHERE concrete_path = '/products/retract-me/integrations/other'`,
      ),
    ).toEqual({ a: Q, b: null });

    const rows = (await t.all('SELECT * FROM audit_log ORDER BY action, entity_id')) as AuditRow[];
    expect(rows.map((r) => [r.action, r.entity_id])).toEqual([
      ['integration.deleted', 'ep1'],
      ['integration.deleted', 'i1'],
      ['integration.updated', 'i2'],
      ['product.deleted', P],
      ['product_version.deleted', 'pv1'],
      ['review.deleted', 'rv1'],
    ]);
    for (const r of rows) {
      expect(r.actor_type).toBe('system');
      expect(r.created_at).toBe(NOW);
      expect(r.id).toMatch(/^[0-9a-f-]{36}$|^audit-product$/);
      const meta = JSON.parse(r.metadata);
      expect(meta).toMatchObject({
        issue: 'AECI-687',
        operator: 'ops@example.com',
        force: true,
        delete_evidenced_pairs: true,
        retracted_product_id: P,
      });
    }
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);

    const byEntity = Object.fromEntries(rows.map((r) => [r.entity_id, r]));
    expect(JSON.parse(byEntity.i1!.before_state)).toMatchObject({
      table: 'integrations',
      row: { id: 'i1', source_product_id: P, target_product_id: Q },
      cascade: { claims: 1, attestations: 1, field_challenges: 1, vendor_links: 1 },
    });
    expect(JSON.parse(byEntity.ep1!.metadata).table).toBe('connector_evidenced_pairs');
    expect(JSON.parse(byEntity.ep1!.before_state)).toMatchObject({
      cascade: { claims: 1, attestations: 0 },
    });
    expect(JSON.parse(byEntity.i2!.before_state)).toEqual({ powered_by_product_id: P });
    expect(byEntity.rv1!.before_state).not.toContain('private body text');
    expect(byEntity.rv1!.before_state).not.toContain('private reply text');
    expect(JSON.parse(byEntity.rv1!.before_state)).toMatchObject({
      table: 'reviews',
      row: { id: 'rv1', product_id: P },
      cascade: { review_responses: 1 },
    });
    expect(JSON.parse(byEntity[P]!.before_state)).toMatchObject({
      table: 'products',
      removed: {
        product_categories: 1,
        integrations: 1,
        evidenced_pairs: 1,
        reviews: 1,
        review_responses: 1,
        product_versions: 1,
        vendor_links: 2,
      },
      detached: { page_views: 1, page_view_pairs: 1, powered_by: 1 },
    });
    t.dispose();
  });

  it('never deletes a connector product with a catalogue, and never tombstones it', async () => {
    const t = await makeTestDb();
    await seed(t);
    await t.exec(
      `INSERT INTO connector_catalogs (id, connector_product_id, created_at, updated_at) VALUES ('cc1', '${C}', ${TS}, ${TS});`,
    );
    const fp = await footprintOf(t, C);
    expect(fp.connectorCatalogs).toBe(1);
    expect(classifyRetraction(fp).refusals).toHaveLength(1);
    // Even if the plan were run anyway (a row that appeared after the CLI's check),
    // the guarded product DELETE and tombstone both no-op.
    await apply(
      t,
      buildDeleteStatements({
        product: { id: C, slug: 'connector', name: 'connector', promotion_status: 'promoted' },
        footprint: fp,
        auditId: 'audit-connector',
        now: NOW,
        force: true,
      }),
    );
    expect(await t.get(`SELECT count(*) AS n FROM products WHERE id = '${C}'`)).toEqual({
      n: 1,
    });
    expect(await t.get(`SELECT count(*) AS n FROM connector_catalogs`)).toEqual({ n: 1 });
    expect(
      await t.get(`SELECT count(*) AS n FROM audit_log WHERE action = 'product.deleted'`),
    ).toEqual({ n: 0 });
    t.dispose();
  });

  it('writes only the product tombstone for a clean stub', async () => {
    const t = await makeTestDb();
    await seed(t);
    await t.exec(
      `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ('prod-stub', 'stub', 'stub', ${TS}, ${TS});`,
    );
    await t.exec(
      `INSERT INTO product_categories (product_id, category_id, created_at) VALUES ('prod-stub', 'cat1', ${TS});`,
    );
    const fp = await footprintOf(t, 'prod-stub');
    expect(classifyRetraction(fp).safe).toBe(true);
    await apply(
      t,
      buildDeleteStatements({
        product: { id: 'prod-stub', slug: 'stub', name: 'stub', promotion_status: 'promoted' },
        footprint: fp,
        auditId: 'audit-stub',
        now: NOW,
      }),
    );
    const rows = await t.all('SELECT id, action, entity_id FROM audit_log');
    expect(rows).toEqual([{ id: 'audit-stub', action: 'product.deleted', entity_id: 'prod-stub' }]);
    expect(
      await t.get(`SELECT count(*) AS n FROM product_categories WHERE product_id = 'prod-stub'`),
    ).toEqual({ n: 0 });
    t.dispose();
  });

  describe('licenses on the product (AECI-1350)', () => {
    const LIC_P = 'prod-lic';
    const seedLicenses = async (t: TestDb) => {
      await t.exec(
        `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ('${LIC_P}', 'lic', 'lic', ${TS}, ${TS});`,
      );
      await t.exec(
        `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v-lic', 'v-lic', 'V', ${TS}, ${TS});`,
      );
      await t.exec(
        `INSERT INTO billing_accounts (id, vendor_id, name, created_at, updated_at) VALUES ('ba1', 'v-lic', 'V', ${TS}, ${TS});`,
      );
      // l1 live and assigned, flagged to release at renewal; l2 ended, its product kept
      // as history (decision 14, revoked); l3 live on another product, untouched.
      await t.exec(
        `INSERT INTO licenses (id, billing_account_id, source, starts_at, ends_at, assigned_product_id, assigned_at, release_at_renewal, created_at, updated_at) VALUES ('l1', 'ba1', 'complimentary', ${TS}, '2027-09-01T00:00:00.000Z', '${LIC_P}', ${TS}, true, ${TS}, ${TS});`,
      );
      await t.exec(
        `INSERT INTO licenses (id, billing_account_id, source, starts_at, ended_at, end_reason, assigned_product_id, assigned_at, created_at, updated_at) VALUES ('l2', 'ba1', 'invoice', ${TS}, '2026-09-10T00:00:00.000Z', 'revoked', '${LIC_P}', ${TS}, ${TS}, ${TS});`,
      );
      await t.exec(
        `INSERT INTO licenses (id, billing_account_id, source, starts_at, assigned_product_id, assigned_at, created_at, updated_at) VALUES ('l3', 'ba1', 'complimentary', ${TS}, '${Q}', ${TS}, ${TS}, ${TS});`,
      );
    };
    const product: ProductRow = {
      id: LIC_P,
      slug: 'lic',
      name: 'lic',
      promotion_status: 'promoted',
    };
    type LicenseRow = {
      id: string;
      assigned_product_id: string | null;
      assigned_at: string | null;
      release_at_renewal: boolean;
      updated_at: string;
    };
    const licenseRows = async (t: TestDb) =>
      (await t.all(
        `SELECT id, assigned_product_id, assigned_at, release_at_renewal, updated_at FROM licenses ORDER BY id`,
      )) as LicenseRow[];

    it('counts live and ended licenses, and refuses a live one without --force', async () => {
      const t = await makeTestDb();
      await seed(t);
      await seedLicenses(t);
      const fp = await footprintOf(t, LIC_P);
      expect(fp.licensesLive).toBe(1);
      expect(fp.licensesEnded).toBe(1);
      const c = classifyRetraction(fp);
      expect(c.safe).toBe(false);
      expect(c.refusals).toEqual([]);
      expect(c.blockers).toEqual([expect.stringContaining('1 live Managed license(s)')]);
      expect(formatFootprintReport(product, fp)).toContain('live licenses (unassigned, kept)');
      // An ended license alone never blocks.
      expect(classifyRetraction({ ...fp, licensesLive: 0 }).safe).toBe(true);
      t.dispose();
    });

    it('unassigns every license explicitly, with a license.unassigned row each', async () => {
      const t = await makeTestDb();
      await seed(t);
      await seedLicenses(t);
      const fp = await footprintOf(t, LIC_P);
      const plan = buildDeleteStatements({
        product,
        footprint: fp,
        auditId: 'audit-lic',
        now: NOW,
        force: true,
        operator: 'ops@example.com',
      });
      // FK enforcement OFF: the SET NULL cannot do the work, so the rows below were
      // changed by the plan's own statements.
      await withoutForeignKeys(t, () => apply(t, plan));

      expect(await t.get(`SELECT count(*) AS n FROM products WHERE id = '${LIC_P}'`)).toEqual({
        n: 0,
      });
      expect(await foreignKeyCheck(t)).toEqual([]);
      expect(await licenseRows(t)).toEqual([
        // Live: what `unassignLicenseStatements` writes.
        {
          id: 'l1',
          assigned_product_id: null,
          assigned_at: null,
          release_at_renewal: false,
          updated_at: NOW,
        },
        // Ended: only the pointer, as the FK would, plus the bump.
        {
          id: 'l2',
          assigned_product_id: null,
          assigned_at: '2026-09-01T00:00:00.000Z',
          release_at_renewal: false,
          updated_at: NOW,
        },
        {
          id: 'l3',
          assigned_product_id: Q,
          assigned_at: '2026-09-01T00:00:00.000Z',
          release_at_renewal: false,
          updated_at: '2026-09-01T00:00:00.000Z',
        },
      ]);

      const rows = (await t.all(
        `SELECT actor_id, actor_type, action, entity_type, entity_id, before_state, after_state, metadata, vendor_id, product_id, vendor_tier, vendor_entitlement_status, created_at FROM audit_log WHERE action = 'license.unassigned' ORDER BY metadata->>'license_id'`,
      )) as Array<Record<string, string | null>>;
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r).toMatchObject({
          actor_id: null,
          actor_type: 'system',
          action: LICENSE_ACTION.unassigned,
          entity_type: LICENSE_ENTITY_TYPE,
          entity_id: 'ba1',
          vendor_id: 'v-lic',
          product_id: LIC_P,
          // The plan before the write: one live license, term not over.
          vendor_tier: 'verified',
          vendor_entitlement_status: 'active',
          created_at: NOW,
        });
        expect(JSON.parse(r.metadata!)).toMatchObject({
          source: 'ops-cli',
          issue: 'AECI-687',
          operator: 'ops@example.com',
          table: 'licenses',
          retracted_product_id: LIC_P,
          force: true,
          verified_flipped: false,
        });
      }
      const [live, ended] = rows;
      expect(JSON.parse(live!.metadata!).license_id).toBe('l1');
      expect(JSON.parse(live!.before_state!)).toEqual({
        source: 'complimentary',
        starts_at: '2026-09-01T00:00:00.000Z',
        ends_at: '2027-09-01T00:00:00.000Z',
        ended_at: null,
        end_reason: null,
        reference: null,
        stripe_subscription_id: null,
        assigned_product_id: LIC_P,
        release_at_renewal: true,
        cancel_at_term_end: false,
        cancel_reason: null,
      });
      expect(JSON.parse(live!.after_state!)).toMatchObject({
        assigned_product_id: null,
        release_at_renewal: false,
        ended_at: null,
      });
      expect(JSON.parse(ended!.metadata!).license_id).toBe('l2');
      expect(JSON.parse(ended!.before_state!)).toMatchObject({
        assigned_product_id: LIC_P,
        ended_at: '2026-09-10T00:00:00.000Z',
        end_reason: 'revoked',
      });
      expect(JSON.parse(ended!.after_state!)).toMatchObject({
        assigned_product_id: null,
        ended_at: '2026-09-10T00:00:00.000Z',
      });
      expect(
        JSON.parse(
          (
            (await t.get(
              `SELECT before_state FROM audit_log WHERE action = 'product.deleted'`,
            )) as { before_state: string }
          ).before_state,
        ).detached,
      ).toMatchObject({ licenses_live: 1, licenses_ended: 1 });
      t.dispose();
    });

    it('records the plan snapshot as expired when every live term is over', async () => {
      const t = await makeTestDb();
      await seed(t);
      await seedLicenses(t);
      await t.exec(
        `UPDATE licenses SET ends_at = '2026-09-15T00:00:00.000Z' WHERE ended_at IS NULL;`,
      );
      await apply(
        t,
        buildDeleteStatements({
          product,
          footprint: await footprintOf(t, LIC_P),
          auditId: 'audit-lic',
          now: NOW,
          force: true,
        }),
      );
      const statuses = await t.all(
        `SELECT DISTINCT vendor_entitlement_status AS s FROM audit_log WHERE action = 'license.unassigned'`,
      );
      expect(statuses).toEqual([{ s: 'expired' }]);
      t.dispose();
    });

    // `licensePlanStatusSql` is a SQL copy of `licensePlanSnapshot`'s split. Pinned per
    // end reason of the latest ended license (AECI-1589 added `banned`).
    it.each([...LICENSE_END_REASONS, null])(
      'records the snapshot licensePlanSnapshot gives when every license ended (%s)',
      async (endReason) => {
        const t = await makeTestDb();
        await seed(t);
        await seedLicenses(t);
        const endedAt = '2026-09-15T00:00:00.000Z';
        await t.run(
          `UPDATE licenses SET ended_at = ?, end_reason = ? WHERE id IN ('l1', 'l3')`,
          endedAt,
          endReason,
        );
        await apply(
          t,
          buildDeleteStatements({
            product,
            footprint: await footprintOf(t, LIC_P),
            auditId: 'audit-lic',
            now: NOW,
            force: true,
          }),
        );
        const rows = (await t.all(`SELECT ends_at, ended_at, end_reason FROM licenses`)) as {
          ends_at: string | null;
          ended_at: string | null;
          end_reason: string | null;
        }[];
        const expected = licensePlanSnapshot(
          rows.map((r) => ({ endsAt: r.ends_at, endedAt: r.ended_at, endReason: r.end_reason })),
          NOW,
        ).status;
        const statuses = await t.all(
          `SELECT DISTINCT vendor_entitlement_status AS s FROM audit_log WHERE action = 'license.unassigned'`,
        );
        expect(statuses).toEqual([{ s: expected }]);
        if (endReason === 'banned') expect(expected).toBe('revoked');
        t.dispose();
      },
    );

    it('frees no license when the product DELETE is refused at write time', async () => {
      const t = await makeTestDb();
      await seed(t);
      await seedLicenses(t);
      const fp = await footprintOf(t, LIC_P);
      // A connector catalogue appeared after the dry run.
      await t.exec(
        `INSERT INTO connector_catalogs (id, connector_product_id, created_at, updated_at) VALUES ('cc-lic', '${LIC_P}', ${TS}, ${TS});`,
      );
      const before = await licenseRows(t);
      await apply(
        t,
        buildDeleteStatements({
          product,
          footprint: fp,
          auditId: 'audit-lic',
          now: NOW,
          force: true,
        }),
      );
      expect(await licenseRows(t)).toEqual(before);
      expect(
        await t.get(`SELECT count(*) AS n FROM audit_log WHERE action = 'license.unassigned'`),
      ).toEqual({ n: 0 });
      t.dispose();
    });

    it('never names licenses or billing_accounts on a tier without migration 0073', () => {
      const plan = buildDeleteStatements(deleteArgs({ licensesTable: false })).join('\n');
      expect(plan).not.toContain('"licenses"');
      expect(plan).not.toContain('"billing_accounts"');
      expect(buildFootprintSql(PRODUCT.id, { licensesTable: false })).not.toContain('"licenses"');
    });

    it('finds the licenses table with the LICENSES_TABLE_SQL probe on the migrated schema', async () => {
      const t = await makeTestDb();
      expect(await t.get(LICENSES_TABLE_SQL)).toEqual({ name: 'licenses' });
      t.dispose();
    });

    it("writes lib/license.ts's own entity type and action", () => {
      expect(LICENSE_AUDIT_ENTITY_TYPE).toBe(LICENSE_ENTITY_TYPE);
      expect(LICENSE_UNASSIGNED_ACTION).toBe(LICENSE_ACTION.unassigned);
    });
  });
});

describe('vendor-held integrations are refused, --force or not (AECI-1005)', () => {
  const footprintWithProbe = async (t: TestDb, id: string): Promise<RetractFootprint> => {
    const ddl = await catalogDdl(t, 'integrations');
    return parseFootprint(
      (await t.get(
        buildFootprintSql(id, {
          vendorHeldColumns: ddlHasVendorHeldColumns(ddl),
          vendorLinksTable: Boolean(await t.get(VENDOR_LINKS_TABLE_SQL)),
          reviewResponsesTable: Boolean(await t.get(REVIEW_RESPONSES_TABLE_SQL)),
          pageViewPairColumns: await hasPageViewPairColumns(t),
          licensesTable: Boolean(await t.get(LICENSES_TABLE_SQL)),
          productDataObjectsTable: Boolean(await t.get(PRODUCT_DATA_OBJECTS_TABLE_SQL)),
        }),
      )) as RawFootprintRow,
    );
  };
  const markI1 = async (t: TestDb, set: string) =>
    await t.run(`UPDATE integrations SET ${set} WHERE id = 'i1'`);

  it('refuses a product whose endpoint integration its owner has claimed', async () => {
    const t = await makeTestDb();
    await seed(t);
    await markI1(t, `claimed_at = ${TS}`);
    const fp = await footprintWithProbe(t, P);
    expect(fp.vendorHeldIntegrations).toBe(1);
    const verdict = classifyRetraction(fp);
    expect(verdict.safe).toBe(false);
    // A refusal, not a blocker: `--force` only waives blockers.
    expect(verdict.refusals).toEqual([expect.stringMatching(/vendor-held/)]);
    t.dispose();
  });

  it('refuses a vendor-held integration even with --delete-evidenced-pairs (AECI-904)', async () => {
    // The AECI-904 flag waives the evidenced-pair refusal only. It must never become a
    // second way round the vendor-held one.
    const t = await makeTestDb();
    await seed(t);
    await markI1(t, `claimed_at = ${TS}`);
    const verdict = classifyRetraction(await footprintWithProbe(t, P), {
      deleteEvidencedPairs: true,
    });
    expect(verdict.safe).toBe(false);
    expect(verdict.refusals).toEqual([expect.stringMatching(/vendor-held/)]);
    t.dispose();
  });

  it('refuses a product whose endpoint integration a vendor created', async () => {
    const t = await makeTestDb();
    await seed(t);
    await markI1(t, `origin = 'vendor'`);
    expect(classifyRetraction(await footprintWithProbe(t, P)).refusals).toHaveLength(1);
    t.dispose();
  });

  it('does not refuse an AECi-seeded, unclaimed integration (still a --force blocker)', async () => {
    const t = await makeTestDb();
    await seed(t);
    const verdict = classifyRetraction(await footprintWithProbe(t, P));
    expect(verdict.refusals).toEqual([]);
    expect(verdict.blockers.length).toBeGreaterThan(0);
    t.dispose();
  });

  it('still reads a footprint on a database without migration 0044', async () => {
    // A tier before 0044: the vendor-held columns dropped from integrations, and every
    // later table and column the flags below mark absent dropped too.
    const t = await makeTestDb();
    await t.exec(DROP_0044);
    await t.exec(
      [
        'ALTER TABLE connector_evidenced_pairs DROP COLUMN claimed_at CASCADE, DROP COLUMN origin CASCADE',
        'ALTER TABLE page_views DROP COLUMN pair_product_a_id CASCADE, DROP COLUMN pair_product_b_id CASCADE',
        'ALTER TABLE audit_log DROP COLUMN vendor_id CASCADE, DROP COLUMN product_id CASCADE, DROP COLUMN vendor_tier CASCADE, DROP COLUMN vendor_entitlement_status CASCADE',
        'ALTER TABLE integration_field_challenges DROP COLUMN evidenced_pair_id CASCADE',
        'DROP TABLE integration_vendor_links, review_responses, review_updates, product_data_objects, licenses, claim_threads, claim_owner_answers, claim_aeci_corrections CASCADE',
      ].join(';\n'),
    );
    await seed(t);
    const ddl = await catalogDdl(t, 'integrations');
    expect(ddlHasVendorHeldColumns(ddl)).toBe(false);
    expect((await footprintWithProbe(t, P)).vendorHeldIntegrations).toBe(0);
    t.dispose();
  });
});

describe('vendor-held evidenced pairs are refused, whatever the flags (AECI-1088)', () => {
  const footprintWithProbes = async (t: TestDb, id: string): Promise<RetractFootprint> => {
    return parseFootprint(
      (await t.get(
        buildFootprintSql(id, {
          vendorHeldColumns: ddlHasVendorHeldColumns(await catalogDdl(t, 'integrations')),
          vendorHeldPairColumns: ddlHasVendorHeldColumns(
            await catalogDdl(t, 'connector_evidenced_pairs'),
          ),
          vendorLinksTable: Boolean(await t.get(VENDOR_LINKS_TABLE_SQL)),
          reviewResponsesTable: Boolean(await t.get(REVIEW_RESPONSES_TABLE_SQL)),
          pageViewPairColumns: await hasPageViewPairColumns(t),
          licensesTable: Boolean(await t.get(LICENSES_TABLE_SQL)),
          productDataObjectsTable: Boolean(await t.get(PRODUCT_DATA_OBJECTS_TABLE_SQL)),
        }),
      )) as RawFootprintRow,
    );
  };
  const markEp1 = async (t: TestDb, set: string) =>
    await t.run(`UPDATE connector_evidenced_pairs SET ${set} WHERE id = 'ep1'`);

  it.each([
    ['claimed', `claimed_at = ${TS}`],
    ['vendor-created', `origin = 'vendor'`],
  ])(
    'refuses a %s pair with --delete-evidenced-pairs, and with --force as well',
    async (_label, set) => {
      const t = await makeTestDb();
      await seed(t);
      await markEp1(t, set);
      const fp = await footprintWithProbes(t, P);
      expect(fp.vendorHeldEvidencedPairs).toBe(1);
      // `--force` waives blockers only; the CLI refuses on any refusal first.
      const verdict = classifyRetraction(fp, { deleteEvidencedPairs: true });
      expect(verdict.safe).toBe(false);
      expect(verdict.evidencedPairRefusal).toBeNull();
      expect(verdict.refusals).toEqual([
        expect.stringMatching(/vendor-held connector-evidenced pair.*--delete-evidenced-pairs/),
      ]);
      t.dispose();
    },
  );

  it('still lets --delete-evidenced-pairs cover an AECi-seeded pair', async () => {
    const t = await makeTestDb();
    await seed(t);
    const fp = await footprintWithProbes(t, P);
    expect(fp.vendorHeldEvidencedPairs).toBe(0);
    const verdict = classifyRetraction(fp, { deleteEvidencedPairs: true });
    expect(verdict.refusals).toEqual([]);
    expect(verdict.evidencedPairRefusal).toBeNull();
    t.dispose();
  });

  it('still reads a footprint on a database without migration 0049', async () => {
    // A tier before 0049: the vendor-held columns dropped from connector_evidenced_pairs.
    const t = await makeTestDb();
    await t.exec(
      'ALTER TABLE connector_evidenced_pairs DROP COLUMN claimed_at CASCADE, DROP COLUMN origin CASCADE',
    );
    await seed(t);
    const ddl = await catalogDdl(t, 'connector_evidenced_pairs');
    expect(ddlHasVendorHeldColumns(ddl)).toBe(false);
    expect((await footprintWithProbes(t, P)).vendorHeldEvidencedPairs).toBe(0);
    t.dispose();
  });

  it('shows the vendor-held pair count in the footprint report', async () => {
    const t = await makeTestDb();
    await seed(t);
    await markEp1(t, `claimed_at = ${TS}`);
    const report = formatFootprintReport(PRODUCT, await footprintWithProbes(t, P));
    expect(report).toMatch(/vendor-held \(REFUSE\)\s+1/);
    t.dispose();
  });
});

describe('the delete plan re-checks vendor-held at write time (AECI-1088 review)', () => {
  const args = async (t: TestDb, deleteEvidencedPairs: boolean) => ({
    product: await productRow(t, P),
    footprint: await footprintOf(t, P),
    auditId: 'audit-race',
    now: NOW,
    force: true,
    deleteEvidencedPairs,
  });
  const snapshot = async (t: TestDb) => ({
    products: await t.all('SELECT id FROM products ORDER BY id'),
    integrations: await t.all('SELECT id FROM integrations ORDER BY id'),
    pairs: await t.all('SELECT id FROM connector_evidenced_pairs ORDER BY id'),
    claims: await t.all('SELECT id FROM claims ORDER BY id'),
    attestations: await t.all('SELECT id FROM attestations ORDER BY id'),
    audit: await t.all('SELECT id FROM audit_log ORDER BY id'),
  });

  it.each([
    ['a pair', `UPDATE connector_evidenced_pairs SET claimed_at = ${TS} WHERE id = 'ep1'`],
    ['an integration', `UPDATE integrations SET origin = 'vendor' WHERE id = 'i1'`],
  ])(
    'aborts before any write when %s becomes vendor-held between the check and --apply',
    async (_label, claim) => {
      const t = await makeTestDb();
      await seed(t);
      // The plan is built from a footprint read while nothing was vendor-held...
      const statements = buildDeleteStatements(await args(t, true));
      expect(statements[0]).toContain(RETRACT_VENDOR_HELD_TOKEN);
      // ...then the owner claims before the execute runs.
      await t.run(claim);
      const before = await snapshot(t);
      await expect(apply(t, statements)).rejects.toSatisfy((e) =>
        isAbortError(e, RETRACT_VENDOR_HELD_TOKEN),
      );
      expect(await snapshot(t)).toEqual(before);
      t.dispose();
    },
  );

  it('the product DELETE and its tombstone carry the vendor-held guard too', async () => {
    const t = await makeTestDb();
    await seed(t);
    const statements = buildDeleteStatements(await args(t, true));
    const productDelete = statements.find((q) => q.startsWith('DELETE FROM "products"'))!;
    expect(productDelete).toContain(
      `NOT EXISTS (SELECT 1 FROM "connector_evidenced_pairs" WHERE "id" IN`,
    );
    expect(productDelete).toMatch(/"claimed_at" IS NOT NULL OR "origin" = 'vendor'\)\)/);
    t.dispose();
  });

  it('stamps every tombstone with the retracted product id (AECI-1192)', async () => {
    const t = await makeTestDb();
    await seed(t);
    await apply(t, buildDeleteStatements(await args(t, true)));
    const rows = (await t.all('SELECT action, product_id, vendor_id FROM audit_log')) as Array<{
      action: string;
      product_id: string | null;
      vendor_id: string | null;
    }>;
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.product_id).toBe(P);
      // No holder survives the plan, so no vendor is named.
      expect(row.vendor_id).toBeNull();
    }
    t.dispose();
  });

  it('reads 0063 off the audit_log DDL', async () => {
    const t = await makeTestDb();
    const ddl = await catalogDdl(t, 'audit_log');
    expect(ddlHasAuditVendorColumns(ddl)).toBe(true);
    t.dispose();
    // A tier before 0063: its audit_log columns dropped.
    const old = await makeTestDb();
    await old.exec(
      'ALTER TABLE audit_log DROP COLUMN vendor_id CASCADE, DROP COLUMN product_id CASCADE, DROP COLUMN vendor_tier CASCADE, DROP COLUMN vendor_entitlement_status CASCADE',
    );
    const oldDdl = await catalogDdl(old, 'audit_log');
    expect(ddlHasAuditVendorColumns(oldDdl)).toBe(false);
    old.dispose();
  });

  it('still retracts when nothing in scope is vendor-held', async () => {
    const t = await makeTestDb();
    await seed(t);
    await apply(t, buildDeleteStatements(await args(t, true)));
    expect(await t.get(`SELECT count(*) AS n FROM products WHERE id = '${P}'`)).toEqual({
      n: 0,
    });
    t.dispose();
  });

  it('never names the columns on a tier without them', async () => {
    // A tier before 0044: the vendor-held columns dropped from integrations, and every
    // later table and column the flags below mark absent dropped too.
    const t = await makeTestDb();
    await t.exec(DROP_0044);
    await t.exec(
      [
        'ALTER TABLE connector_evidenced_pairs DROP COLUMN claimed_at CASCADE, DROP COLUMN origin CASCADE',
        'ALTER TABLE page_views DROP COLUMN pair_product_a_id CASCADE, DROP COLUMN pair_product_b_id CASCADE',
        'ALTER TABLE audit_log DROP COLUMN vendor_id CASCADE, DROP COLUMN product_id CASCADE, DROP COLUMN vendor_tier CASCADE, DROP COLUMN vendor_entitlement_status CASCADE',
        'ALTER TABLE integration_field_challenges DROP COLUMN evidenced_pair_id CASCADE',
        'DROP TABLE integration_vendor_links, review_responses, review_updates, product_data_objects, licenses, claim_threads, claim_owner_answers, claim_aeci_corrections CASCADE',
      ].join(';\n'),
    );
    await seed(t);
    const footprint = parseFootprint(
      (await t.get(
        buildFootprintSql(P, {
          vendorLinksTable: false,
          reviewResponsesTable: false,
          pageViewPairColumns: false,
          licensesTable: false,
          productDataObjectsTable: false,
        }),
      )) as RawFootprintRow,
    );
    const statements = buildDeleteStatements({
      product: await productRow(t, P),
      auditId: 'audit-race',
      now: NOW,
      force: true,
      deleteEvidencedPairs: true,
      footprint,
      vendorLinksTable: false,
      reviewResponsesTable: false,
      // AECI-1613: nor 0108's `review_updates`.
      reviewUpdatesTable: false,
      // AECI-2343: nor 0147's `product_data_objects`.
      productDataObjectsTable: false,
      // AECI-929: nor 0067's `page_views` pair columns.
      pageViewPairColumns: false,
      vendorHeldColumns: false,
      vendorHeldPairColumns: false,
      // AECI-2039: nor 0131's `claim_owner_answers`.
      claimOwnerAnswersTable: false,
      // AECI-2139: nor 0138's `claim_aeci_corrections`.
      claimAeciCorrectionsTable: false,
      // AECI-1092: nor 0050's evidenced contest anchor.
      evidencedContestAnchor: false,
      // AECI-1192: nor 0063's `audit_log` columns.
      auditVendorColumns: false,
      // AECI-1350: nor 0073's `licenses` table.
      licensesTable: false,
      // AECI-1536: nor 0100's `claim_threads`.
      claimThreadsTable: false,
    });
    expect(statements.join('\n')).not.toMatch(/claimed_at/);
    expect(statements.join('\n')).not.toMatch(/claim_threads/);
    expect(statements.join('\n')).not.toMatch(/"product_id"\) SELECT/);
    expect(statements.join('\n')).not.toMatch(/"evidenced_pair_id"/);
    await apply(t, statements);
    t.dispose();
  });
});

describe('private row threads on a deleted claim (AECI-1536)', () => {
  it('closes an open thread claim_removed, snapshots its anchor, and keeps a closed one', async () => {
    const t = await makeTestDb();
    await seed(t);
    const run = async (sql: string) => await t.exec(sql);
    await run(
      `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v2', 'v2', 'V2', ${TS}, ${TS});`,
    );
    // An open thread on cl1 (i1), and an already-retired one on cl2 (ep1).
    await run(
      `INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, created_at) VALUES ('th1', 'cl1', 'v1', 'v2', ${TS});`,
    );
    await run(
      `INSERT INTO claim_thread_messages (id, thread_id, author_vendor_id, body, created_at) VALUES ('m1', 'th1', 'v1', 'private text', ${TS});`,
    );
    await run(
      `INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, closed_at, closed_reason, created_at) VALUES ('th2', 'cl2', 'v1', 'v2', ${TS}, 'retired', ${TS});`,
    );
    await apply(
      t,
      buildDeleteStatements({
        product: await productRow(t, P),
        footprint: await footprintOf(t, P),
        auditId: 'audit-product',
        now: NOW,
        force: true,
        deleteEvidencedPairs: true,
      }),
    );

    const threads = (
      (await t.all(
        'SELECT id, claim_id, closed_at, closed_reason, anchor_snapshot FROM claim_threads ORDER BY id',
      )) as Array<Record<string, unknown> & { anchor_snapshot: string }>
    ).map((r) => ({ ...r, anchor_snapshot: JSON.parse(r.anchor_snapshot) as unknown }));
    expect(threads).toEqual([
      {
        id: 'th1',
        claim_id: null,
        closed_at: NOW,
        closed_reason: 'claim_removed',
        anchor_snapshot: { anchorId: 'i1', dataObjectId: 'do1' },
      },
      {
        id: 'th2',
        claim_id: null,
        closed_at: '2026-09-01T00:00:00.000Z',
        closed_reason: 'retired',
        anchor_snapshot: { anchorId: 'ep1', dataObjectId: 'do1' },
      },
    ]);
    // The message survives, text and all, for AECi and both companies (§15.10).
    expect(await t.all('SELECT body FROM claim_thread_messages')).toEqual([
      { body: 'private text' },
    ]);
    // One `thread.closed` row, for the thread that was open. No message text.
    const rows = (await t.all(
      "SELECT entity_type, entity_id, after_state, metadata FROM audit_log WHERE action = 'thread.closed'",
    )) as { entity_type: string; entity_id: string; after_state: string; metadata: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entity_type: 'claim_thread', entity_id: 'th1' });
    expect(JSON.parse(rows[0]!.after_state)).toEqual({
      closedAt: NOW,
      closedReason: 'claim_removed',
    });
    // The keys every other close writes (AECI-1544).
    const metadata = JSON.parse(rows[0]!.metadata) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      claimId: 'cl1',
      closedReason: 'claim_removed',
      table: 'claim_threads',
    });
    expect(metadata).not.toHaveProperty('claim_id');
    expect(rows[0]!.metadata).not.toContain('private text');

    // AECI-1548: one close notice per company, for the open thread only.
    const notices = (await t.all(
      "SELECT entity_type, entity_id, vendor_id, metadata FROM audit_log WHERE action = 'notification.sent' ORDER BY vendor_id",
    )) as { entity_type: string; entity_id: string; vendor_id: string; metadata: string }[];
    expect(notices.map((n) => [n.entity_type, n.entity_id, n.vendor_id])).toEqual([
      ['claim_thread', 'th1', 'v1'],
      ['claim_thread', 'th1', 'v2'],
    ]);
    expect(JSON.parse(notices[0]!.metadata)).toEqual({
      kind: 'thread_closed',
      notificationId: 'portal-thread-closed',
      vendorId: 'v1',
      otherVendorId: 'v2',
      otherVendorName: 'V2',
      threadId: 'th1',
      claimId: 'cl1',
      closedReason: 'claim_removed',
      dataObject: { slug: 'rfis', name: 'RFIs' },
    });
    expect(notices.map((n) => n.metadata).join()).not.toContain('private text');
    t.dispose();
  });

  it('pins its constants to the thread lifecycle module', () => {
    expect(THREAD_CLOSED_ACTION).toBe(LIFECYCLE_THREAD_CLOSED_ACTION);
    expect(THREAD_AUDIT_ENTITY_TYPE).toBe(LIFECYCLE_THREAD_ENTITY_TYPE);
    expect(THREAD_CLOSED_NOTIFICATION_ID).toBe(LIFECYCLE_THREAD_CLOSED_NOTIFICATION_ID);
    expect(THREAD_CLOSED_NOTIFICATION_KIND).toBe(LIFECYCLE_NOTICE_KIND);
    expect(NOTIFICATION_SENT_ACTION).toBe(LEDGER_ACTION);
  });
});

describe('isVendorHeldAbort: the CLI names the sentinel abort (AECI-1088 review)', () => {
  it('recognises the error SQLite raises when the plan sentinel fires', async () => {
    const t = await makeTestDb();
    await seed(t);
    await t.run(`UPDATE connector_evidenced_pairs SET claimed_at = ${TS} WHERE id = 'ep1'`);
    const [sentinel] = buildDeleteStatements({
      product: await productRow(t, P),
      footprint: await footprintOf(t, P),
      auditId: 'audit-abort',
      now: NOW,
      force: true,
      deleteEvidencedPairs: true,
    });
    let message = '';
    try {
      await t.get(sentinel!);
    } catch (err) {
      message = String((err as Error).message);
    }
    expect(message).not.toBe('');
    // Shaped like what `wrangler d1 execute` prints on stderr.
    expect(isVendorHeldAbort(`[ERROR] ${message}: SQLITE_ERROR`)).toBe(true);
    t.dispose();
  });

  it('does not claim a credentials or missing-database failure', () => {
    expect(isVendorHeldAbort('[ERROR] Authentication error [code: 10000]')).toBe(false);
    expect(isVendorHeldAbort("Couldn't find a D1 DB with the name or binding")).toBe(false);
  });

  it('tells the operator nothing was written and to re-run the dry run', () => {
    expect(VENDOR_HELD_ABORT_MESSAGE).toMatch(/Nothing was written/);
    expect(VENDOR_HELD_ABORT_MESSAGE).toMatch(/without --apply/);
    expect(VENDOR_HELD_ABORT_MESSAGE).not.toMatch(/CLOUDFLARE_API_TOKEN/);
  });
});

describe('tableDdlOrThrow: an empty DDL read is could-not-check (AECI-1088 review)', () => {
  it.each(['integrations', 'connector_evidenced_pairs'])('throws for %s', (table) => {
    expect(() => tableDdlOrThrow(undefined, table)).toThrow(/could not read/);
    expect(() => tableDdlOrThrow(null, table)).toThrow(/could not read/);
    expect(() => tableDdlOrThrow('  ', table)).toThrow(/could not read/);
  });

  it('returns the definition it was given, for both tables', async () => {
    const t = await makeTestDb();
    for (const table of ['integrations', 'connector_evidenced_pairs']) {
      const sql = await catalogDdl(t, table);
      expect(ddlHasVendorHeldColumns(tableDdlOrThrow(sql, 'x'))).toBe(true);
    }
    t.dispose();
  });
});

describe('buildCacheTagsForProduct', () => {
  it('always includes the detail + index tags and one per browse facet, deduped', () => {
    const tags = buildCacheTagsForProduct('box-2', {
      ...parseFootprint(RAW_EMPTY),
      categorySlugs: ['document-management', 'document-management'],
      audienceSlugs: ['gc'],
    });
    expect(tags).toContain('product:box-2');
    expect(tags).toContain('index:products');
    expect(tags).toContain('category:document-management');
    expect(tags).toContain('audience:gc');
    expect(tags.filter((t) => t === 'category:document-management')).toHaveLength(1);
  });

  it('adds one vendor tag per vendor slug, deduped', () => {
    const tags = buildCacheTagsForProduct('box-2', {
      ...parseFootprint(RAW_EMPTY),
      vendorSlugs: ['box', 'procore', 'box'],
    });
    expect(tags.filter((t) => t.startsWith('vendor:'))).toEqual(['vendor:box', 'vendor:procore']);
  });

  it('parses a row without the vendor column as no vendors', () => {
    const { vendor_slugs: _omitted, ...older } = { ...RAW_EMPTY, vendor_slugs: null };
    expect(parseFootprint(older).vendorSlugs).toEqual([]);
  });
});

describe('formatFootprintReport', () => {
  it('shows the identity and every footprint row', () => {
    const report = formatFootprintReport(PRODUCT, parseFootprint(RAW_EMPTY));
    expect(report).toContain('box-2');
    expect(report).toContain('226817bb-25d1-4d10-90fa-f346638df821');
    expect(report).toContain('promoted');
    expect(report).toContain('page_views');
    expect(report).toContain('page_views pair side (NULLed, kept)');
  });
});

// ─── Connector-evidenced pairs, against the real connector fixture (AECI-904) ──

const FX = {
  mindcloud: '00000000-0000-4000-8000-000000000790',
  agave: '00000000-0000-4000-8000-000000000791',
  procore: '00000000-0000-4000-8000-000000000800',
  sageIntacct: '00000000-0000-4000-8000-000000000803',
  quickbooks: '00000000-0000-4000-8000-000000000804',
} as const;

/** The migrated schema plus `seed/connector-fixtures.sql`, with one claim and one
 *  attestation on every evidenced pair so the two-level cascade has rows to take. */
async function connectorFixtureDb(): Promise<TestDb> {
  const t = await makeTestDb();
  await t.exec(readFileSync(join(process.cwd(), 'seed', 'connector-fixtures.sql'), 'utf8'));
  await t.exec(
    `INSERT INTO taxonomy_data_objects (id, slug, name, created_at, updated_at) VALUES ('do1', 'rfis', 'RFIs', ${TS}, ${TS});`,
  );
  const pairIds = (
    (await t.all('SELECT id FROM connector_evidenced_pairs ORDER BY id')) as Array<{
      id: string;
    }>
  ).map((r) => r.id);
  // Five since AECI-2043 added a second Sync Service on Procore and Viewpoint Vista.
  expect(pairIds).toHaveLength(5);
  for (const [i, id] of pairIds.entries()) {
    await t.exec(
      `INSERT INTO claims (id, connector_evidenced_pair_id, data_object_id, direction, created_at, updated_at) VALUES ('fx-cl-${i}', '${id}', 'do1', 'both', ${TS}, ${TS});`,
    );
    await t.exec(
      `INSERT INTO attestations (id, claim_id, source, created_at, updated_at) VALUES ('fx-at-${i}', 'fx-cl-${i}', 'aeci', ${TS}, ${TS});`,
    );
  }
  return t;
}

/** The operator step the refusal asks for: unmap upstream (or retire the catalogue)
 *  and let the sync carry it. Simulated here so the pair path is reachable. */
async function clearConnectorRefusals(t: TestDb, productId: string): Promise<void> {
  await t.exec(`DELETE FROM connector_catalogs WHERE connector_product_id = '${productId}';`);
  await t.exec(`DELETE FROM connector_stub_mappings WHERE product_id = '${productId}';`);
}

async function tableCounts(t: TestDb): Promise<Record<string, number>> {
  const tables = (
    (await t.all(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`,
    )) as Array<{ name: string }>
  ).map((r) => r.name);
  return Object.fromEntries(
    await Promise.all(
      tables.map(async (name) => [
        name,
        ((await t.get(`SELECT count(*) AS n FROM "${name}"`)) as { n: number }).n,
      ]),
    ),
  );
}

async function productRow(t: TestDb, id: string): Promise<ProductRow> {
  return (await t.get(
    'SELECT id, slug, name, promotion_status FROM products WHERE id = ?',
    id,
  )) as ProductRow;
}

describe('connector-evidenced pairs (AECI-904)', () => {
  it('counts pairs in all three roles against the connector fixture', async () => {
    const t = await connectorFixtureDb();
    const roles = async (id: string) => {
      const fp = await footprintOf(t, id);
      return [
        fp.evidencedPairs,
        fp.evidencedPairsAsConnector,
        fp.evidencedPairsAsA,
        fp.evidencedPairsAsB,
      ];
    };
    expect(await roles(FX.mindcloud)).toEqual([2, 2, 0, 0]);
    expect(await roles(FX.agave)).toEqual([2, 2, 0, 0]);
    expect(await roles(FX.procore)).toEqual([5, 0, 5, 0]);
    expect(await roles(FX.sageIntacct)).toEqual([1, 0, 0, 1]);
    // Every pair's claim and attestation is in the footprint too.
    expect(await footprintOf(t, FX.procore)).toMatchObject({ claims: 5, attestations: 5 });
    const report = formatFootprintReport(
      await productRow(t, FX.mindcloud),
      await footprintOf(t, FX.mindcloud),
    );
    expect(report).toMatch(/as connector\s+2/);
    expect(report).toMatch(/as endpoint A\s+0/);
    expect(report).toMatch(/as endpoint B\s+0/);
    t.dispose();
  });

  it('refuses a pair-carrying product without the flag, even under --force', async () => {
    const t = await connectorFixtureDb();
    await clearConnectorRefusals(t, FX.sageIntacct);
    const fp = await footprintOf(t, FX.sageIntacct);
    expect(classifyRetraction(fp).refusals).toEqual([]);
    expect(classifyRetraction(fp).evidencedPairRefusal).toContain('1 as endpoint B');
    expect(classifyRetraction(fp, { deleteEvidencedPairs: true }).evidencedPairRefusal).toBeNull();
    t.dispose();
  });

  for (const [role, id, pairs] of [
    ['connector', FX.mindcloud, 2],
    ['endpoint A', FX.procore, 5],
    ['endpoint B', FX.sageIntacct, 1],
  ] as const) {
    it(`with the flag, as ${role}: deletes exactly the counted rows and nothing else`, async () => {
      const t = await connectorFixtureDb();
      await clearConnectorRefusals(t, id);
      const fp = await footprintOf(t, id);
      expect(fp.evidencedPairs).toBe(pairs);
      const before = await tableCounts(t);
      const survivingPairs = await t.all(
        `SELECT id FROM connector_evidenced_pairs WHERE ? NOT IN (connector_product_id, product_a_id, product_b_id) ORDER BY id`,
        id,
      );

      // FK enforcement OFF: the cascade cannot do the work, so every row gone below
      // was removed by an explicit statement.
      await withoutForeignKeys(t, async () =>
        apply(
          t,
          buildDeleteStatements({
            product: await productRow(t, id),
            footprint: fp,
            auditId: 'audit-904',
            now: NOW,
            force: true,
            deleteEvidencedPairs: true,
          }),
        ),
      );

      const after = await tableCounts(t);
      const delta = Object.fromEntries(
        Object.keys(before)
          .filter((k) => before[k] !== after[k])
          .map((k) => [k, after[k]! - before[k]!]),
      );
      const expected: Record<string, number> = {
        products: -1,
        connector_evidenced_pairs: -fp.evidencedPairs,
        claims: -fp.claims,
        attestations: -fp.attestations,
        integrations: -fp.integrations,
        product_vendors: -fp.productVendors,
        product_categories: -fp.productCategories,
        // One tombstone per deleted edge, one per detached powered_by, one product.
        audit_log: fp.integrations + fp.evidencedPairs + fp.poweredBy + 1,
      };
      for (const k of Object.keys(expected)) if (expected[k] === 0) delete expected[k];
      expect(delta).toEqual(expected);

      // No orphan survives the missing cascade.
      expect(await foreignKeyCheck(t)).toEqual([]);
      // Pairs the product is not part of keep their rows, claims and attestations.
      expect(
        await t.all(
          `SELECT id FROM connector_evidenced_pairs WHERE ? NOT IN (connector_product_id, product_a_id, product_b_id) ORDER BY id`,
          id,
        ),
      ).toEqual(survivingPairs);
      const pairTombstones = (await t.get(
        `SELECT count(*) AS n FROM audit_log WHERE action = 'integration.deleted' AND metadata->>'table' = 'connector_evidenced_pairs'`,
      )) as { n: number };
      expect(pairTombstones.n).toBe(pairs);
      t.dispose();
    });
  }

  it('without the flag, a pair that appeared after the check blocks the delete instead of cascading', async () => {
    const t = await connectorFixtureDb();
    await clearConnectorRefusals(t, FX.sageIntacct);
    const product = await productRow(t, FX.sageIntacct);
    // The CLI read a footprint with no pairs; one exists by the time the plan runs.
    await apply(
      t,
      buildDeleteStatements({
        product,
        footprint: parseFootprint(RAW_EMPTY),
        auditId: 'audit-late',
        now: NOW,
        force: true,
      }),
    );
    const n = async (sql: string) => ((await t.get(sql)) as { n: number }).n;
    expect(await n(`SELECT count(*) AS n FROM products WHERE id = '${FX.sageIntacct}'`)).toBe(1);
    expect(
      await n(
        `SELECT count(*) AS n FROM connector_evidenced_pairs WHERE product_b_id = '${FX.sageIntacct}'`,
      ),
    ).toBe(1);
    expect(
      await n(`SELECT count(*) AS n FROM claims WHERE connector_evidenced_pair_id IS NOT NULL`),
    ).toBe(5);
    expect(await n(`SELECT count(*) AS n FROM attestations`)).toBe(5);
    expect(await n(`SELECT count(*) AS n FROM audit_log WHERE action = 'product.deleted'`)).toBe(0);
    t.dispose();
  });

  // AECI-2343 (`STAGE_1_5_SPEC.md` §14.12(b)): the retraction writer class purges both
  // endpoints of every deleted direct row, and its pair page.
  it('purges the other endpoint and the pair page of every deleted integration', async () => {
    const t = await makeTestDb();
    await seed(t);
    const footprint = await footprintOf(t, P);
    expect(footprint.integrationPartnerSlugs.length).toBeGreaterThan(0);
    const tags = buildCacheTagsForProduct('retract-me', footprint);
    expect(tags).toEqual(
      expect.arrayContaining(['product:retract-me', 'product:other', 'pair:other__retract-me']),
    );
    expect(new Set(tags).size).toBe(tags.length);
    t.dispose();
  });

  it('purges the pair page, both endpoints and the connector of every pair', async () => {
    const t = await connectorFixtureDb();
    const tags = buildCacheTagsForProduct('fx-mindcloud', await footprintOf(t, FX.mindcloud));
    expect(tags).toEqual(
      expect.arrayContaining([
        'product:fx-mindcloud',
        'pair:fx-procore__fx-sage-intacct',
        'pair:fx-procore__fx-quickbooks-online',
        'product:fx-procore',
        'product:fx-sage-intacct',
        'product:fx-quickbooks-online',
      ]),
    );
    expect(tags.filter((tag) => tag.startsWith('pair:'))).toHaveLength(2);
    expect(new Set(tags).size).toBe(tags.length);
    t.dispose();
  });

  it('orders the pair tag by slug, not by the id order the table stores', () => {
    const tags = buildCacheTagsForProduct('zeta', {
      ...parseFootprint(RAW_EMPTY),
      evidencedPairSlugs: [{ a: 'zeta', b: 'alpha', connector: 'hub' }],
    });
    expect(tags).toContain('pair:alpha__zeta');
    expect(tags).toContain('product:hub');
  });
});

describe('vendor reach stamp (AECI-2193)', () => {
  // P → Q, and Q → R powered by P, from `seed`. A pair Q–P via connector C. X is
  // untouched. One vendor per product, so each stamp is attributable.
  const OWNERS: Array<[string, string]> = [
    ['v-p', P],
    ['v-q', Q],
    ['v-r', R],
    ['v-c', C],
    ['v-x', 'prod-unrelated'],
  ];
  const WATERMARK_KEY = 'algolia_sync_watermark';

  async function stampFixture(): Promise<TestDb> {
    const t = await makeTestDb();
    await seed(t);
    await t.exec(
      `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ('prod-unrelated', 'unrelated', 'unrelated', ${TS}, ${TS});`,
    );
    for (const [vendor, product] of OWNERS) {
      await t.exec(
        `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('${vendor}', '${vendor}', '${vendor}', ${TS}, ${TS});`,
      );
      await t.exec(
        `INSERT INTO product_vendors (product_id, vendor_id, created_at) VALUES ('${product}', '${vendor}', ${TS});`,
      );
    }
    return t;
  }

  async function updatedAt(t: TestDb): Promise<Record<string, string>> {
    return Object.fromEntries(
      (
        (await t.all(`SELECT id, updated_at FROM vendors ORDER BY id`)) as Array<{
          id: string;
          updated_at: string;
        }>
      ).map((r) => [r.id, r.updated_at]),
    );
  }

  async function stamped(t: TestDb): Promise<string[]> {
    return Object.entries(await updatedAt(t))
      .filter(([, at]) => at !== TS.slice(1, -1))
      .map(([id]) => id)
      .sort();
  }

  async function retract(t: TestDb, deleteEvidencedPairs: boolean): Promise<void> {
    await apply(
      t,
      buildDeleteStatements({
        product: { id: P, slug: 'retract-me', name: 'retract-me', promotion_status: 'promoted' },
        footprint: await footprintOf(t, P),
        auditId: 'audit-2193',
        now: NOW,
        force: true,
        deleteEvidencedPairs,
      }),
    );
  }

  it("stamps the retracted product's vendor, the far endpoint's and the pair connector's", async () => {
    const t = await stampFixture();
    const before = new Date().toISOString();
    await retract(t, true);
    expect(await t.get(`SELECT count(*) AS n FROM products WHERE id = ?`, P)).toEqual({
      n: 0,
    });
    // v-r too: Q → R is powered by P. Reach skips powered_by, but liveness reads it.
    expect(await stamped(t)).toEqual(['v-c', 'v-p', 'v-q', 'v-r']);
    // The database clock at the write, in the toISOString() form the sync compares.
    const at = (await updatedAt(t))['v-q']!;
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(at >= before.slice(0, 19)).toBe(true);
    t.dispose();
  });

  it('re-lives a row powered by a hidden product, and stamps its endpoint vendors', async () => {
    const t = await stampFixture();
    await t.exec(`UPDATE products SET hidden_at = ${TS} WHERE id = '${P}';`);
    await retract(t, true);
    expect(
      await t.get(`SELECT powered_by_product_id AS v FROM integrations WHERE id = 'i2'`),
    ).toEqual({ v: null });
    expect(await stamped(t)).toEqual(expect.arrayContaining(['v-q', 'v-r']));
    t.dispose();
  });

  it('never stamps at or behind a vendors watermark that is ahead of the clock', async () => {
    const t = await stampFixture();
    const ahead = '2999-01-01T00:00:00.000Z';
    await t.run(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES (?, ?, ?)`,
      WATERMARK_KEY,
      JSON.stringify({ vendors: ahead, products: ahead }),
      ahead,
    );
    await retract(t, true);
    expect((await updatedAt(t))['v-q']).toBe('2999-01-01T00:00:00.001Z');
    // An untouched vendor keeps its value.
    expect((await updatedAt(t))['v-x']).toBe(TS.slice(1, -1));
    t.dispose();
  });

  it('purges the page of every vendor it stamps (AECI-2221)', async () => {
    const t = await stampFixture();
    const footprint = await footprintOf(t, P);
    expect([...footprint.vendorSlugs].sort()).toEqual(['v-c', 'v-p', 'v-q', 'v-r']);
    const tags = buildCacheTagsForProduct('retract-me', footprint);
    expect(tags).toEqual(
      expect.arrayContaining(['vendor:v-c', 'vendor:v-p', 'vendor:v-q', 'vendor:v-r']),
    );
    expect(tags).not.toContain('vendor:v-x');
    // The purge set and the stamp are one set: what the retract stamps, it purges.
    await retract(t, true);
    expect(await stamped(t)).toEqual([...footprint.vendorSlugs].sort());
    t.dispose();
  });

  it('leaves the pair arm out when pairs are not deleted', () => {
    const plain = vendorReachStampSql(`'${P}'`, { includePairs: false });
    expect(plain).not.toContain('connector_evidenced_pairs');
    const withPairs = vendorReachStampSql(`'${P}'`, { includePairs: true });
    expect(withPairs).toContain('"connector_product_id"');
  });

  it('runs before the first tombstone and the first delete', () => {
    const stmts = buildDeleteStatements(deleteArgs({ deleteEvidencedPairs: true }));
    const stamp = stmts.findIndex((s) => s.startsWith('UPDATE "vendors"'));
    expect(stamp).toBeGreaterThanOrEqual(0);
    expect(stamp).toBeLessThan(stmts.findIndex((s) => s.startsWith('INSERT INTO "audit_log"')));
    expect(stamp).toBeLessThan(stmts.findIndex((s) => s.startsWith('DELETE ')));
  });

  it("names algolia-sync's watermark key, and the consumer carries the same stamps", () => {
    expect(VENDOR_FRESHNESS_STAMP_SQL).toContain(`'${ALGOLIA_WATERMARK_KEY}'`);
    // The retraction consumer's plain-ESM copies (AECI-2193, AECI-2224).
    expect(CONSUMER_VENDOR_STAMP).toBe(VENDOR_FRESHNESS_STAMP_SQL);
    expect(CONSUMER_PRODUCT_STAMP).toBe(PRODUCT_FRESHNESS_STAMP_SQL);
  });
});

describe('edge scope and endpoint recount (AECI-2249)', () => {
  // From `seed`: P → Q (i1), Q → R powered by P (i2), and pair ep1 Q–P via C.
  const scopeOf = async (t: TestDb, includePairs: boolean) =>
    parseEdgeScope((await t.all(buildEdgeScopeSql(P, { includePairs }))) as EdgeScopeRow[]);
  const counts = async (t: TestDb) =>
    Object.fromEntries(
      (
        (await t.all(`SELECT id, integration_count, updated_at FROM products`)) as Array<{
          id: string;
          integration_count: number;
          updated_at: string;
        }>
      ).map((r) => [r.id, r]),
    );
  const forceArgs = async (
    t: TestDb,
    recount?: ProductDeleteArgs['recount'],
  ): Promise<ProductDeleteArgs> => ({
    product: { id: P, slug: 'retract-me', name: 'retract-me', promotion_status: 'promoted' },
    footprint: await footprintOf(t, P),
    auditId: 'audit-2249',
    now: NOW,
    force: true,
    deleteEvidencedPairs: true,
    ...(recount ? { recount } : {}),
  });

  it('reads the integrations, the pairs and every other product on a deleted or detached edge', async () => {
    const t = await makeTestDb();
    await seed(t);
    expect(await scopeOf(t, true)).toEqual({
      integrationIds: ['i1'],
      pairIds: ['ep1'],
      // Q and R from i1 and the detached i2, C as ep1's connector. Never P.
      recountProductIds: [C, Q, R],
    });
    // Without pairs in scope the pair and its connector drop out.
    expect(await scopeOf(t, false)).toEqual({
      integrationIds: ['i1'],
      pairIds: [],
      recountProductIds: [Q, R],
    });
    t.dispose();
  });

  it('recomputes each endpoint count in the batch and stamps updated_at', async () => {
    const t = await makeTestDb();
    await seed(t);
    await t.exec(`UPDATE products SET integration_count = 9 WHERE id IN ('${Q}', '${R}', '${C}');`);
    const before = new Date().toISOString();
    await apply(
      t,
      buildDeleteStatements(
        await forceArgs(t, {
          productIds: (await scopeOf(t, true)).recountProductIds,
          recomputeSql: recomputeSql(),
        }),
      ),
    );
    const after = await counts(t);
    // i2 survives with its powered_by NULLed, so Q and R keep one live edge each.
    expect(after[Q]!.integration_count).toBe(1);
    expect(after[R]!.integration_count).toBe(1);
    expect(after[C]!.integration_count).toBe(0);
    for (const id of [Q, R, C]) {
      expect(after[id]!.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(after[id]!.updated_at >= before.slice(0, 19)).toBe(true);
    }
    t.dispose();
  });

  it('never stamps a product at or behind a products watermark ahead of the clock', async () => {
    const t = await makeTestDb();
    await seed(t);
    const ahead = '2999-01-01T00:00:00.000Z';
    await t.run(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES (?, ?, ?)`,
      ALGOLIA_WATERMARK_KEY,
      JSON.stringify({ products: ahead }),
      ahead,
    );
    await apply(
      t,
      buildDeleteStatements(await forceArgs(t, { productIds: [Q], recomputeSql: recomputeSql() })),
    );
    expect((await counts(t))[Q]!.updated_at).toBe('2999-01-01T00:00:00.001Z');
    // A product outside the recount keeps its value.
    expect((await counts(t))[R]!.updated_at).toBe(TS.slice(1, -1));
    t.dispose();
  });

  it('reads the products field of the watermark, and keeps the vendors stamp text', () => {
    expect(PRODUCT_FRESHNESS_STAMP_SQL).toContain(`'strict $.products'`);
    expect(PRODUCT_FRESHNESS_STAMP_SQL).toBe(
      VENDOR_FRESHNESS_STAMP_SQL.replaceAll(`'strict $.vendors'`, `'strict $.products'`),
    );
  });

  it('adds no statement without a recount, or with an empty one', async () => {
    const t = await makeTestDb();
    await seed(t);
    const plain = buildDeleteStatements(await forceArgs(t));
    expect(
      buildDeleteStatements(await forceArgs(t, { productIds: [], recomputeSql: 'X __IDS__' })),
    ).toEqual(plain);
    const withRecount = buildDeleteStatements(
      await forceArgs(t, { productIds: [Q, "o'dd"], recomputeSql: 'RECOUNT (__IDS__);' }),
    );
    expect(withRecount.slice(0, plain.length)).toEqual(plain);
    expect(withRecount.slice(plain.length)).toEqual([
      `RECOUNT ('${Q}', 'o''dd');`,
      `UPDATE "products" SET "updated_at" = ${PRODUCT_FRESHNESS_STAMP_SQL} WHERE "id" IN ('${Q}', 'o''dd');`,
    ]);
    t.dispose();
  });
});
