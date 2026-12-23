/**
 * `ops:retract-product --withdraw-connector` (AECI-2047): the supported way to withdraw a
 * connector product together with the pairs it delivers. Real migrations on in-memory
 * SQLite, the plan run statement by statement inside one transaction.
 *
 * The flag lifts the vendor-held refusal for one class only: a pair this product
 * delivers as connector that one of this product's own vendors holds. Every other
 * vendor-held row still refuses, and a connector catalogue still refuses.
 */

import { describe, expect, it } from 'vitest';

import { isAbortError } from '../db/batch';
import { recomputeSql } from '../../scripts/reconcile-product-counts';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  buildConnectorPairListingSql,
  buildDeleteStatements,
  buildEdgeScopeSql,
  parseEdgeScope,
  type EdgeScopeRow,
  buildFootprintSql,
  classifyRetraction,
  formatConnectorPairListing,
  formatFootprintReport,
  parseFootprint,
  RETRACT_VENDOR_HELD_TOKEN,
  WITHDRAW_CONNECTOR_FLAG,
  type ConnectorPairListingRow,
  type ProductRow,
  type RawFootprintRow,
} from './retract-product';

const TS = "'2026-11-01T00:00:00.000Z'";
const NOW = '2026-11-24T12:00:00.000Z';
const SYNC = 'prod-sync'; // the connector being withdrawn, joined to vendor 'v-sync'
const A = 'prod-a';
const B = 'prod-b';
const B2 = 'prod-b2';

/** Run one statement, reader or writer, the way `wrangler d1 execute` does. */
async function sql(t: TestDb, statement: string): Promise<void> {
  await t.query(statement);
}

const pairInsert = (
  id: string,
  connector: string,
  a: string,
  b: string,
  builder: string,
  claimed: boolean,
) =>
  `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, built_by_vendor_id, claimed_at, created_at, updated_at) VALUES ('${id}', '${connector}', '${a}', '${b}', '${builder}', ${claimed ? TS : 'NULL'}, ${TS}, ${TS})`;

async function seed(t: TestDb): Promise<void> {
  for (const id of [SYNC, A, B, B2]) {
    await sql(
      t,
      `INSERT INTO products (id, slug, name, product_role, created_at, updated_at) VALUES ('${id}', '${id}', '${id}', '${id === SYNC ? 'connector' : 'application'}', ${TS}, ${TS})`,
    );
  }
  for (const v of ['v-sync', 'v-other', 'v-endpoint']) {
    await sql(
      t,
      `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('${v}', '${v}', '${v}', ${TS}, ${TS})`,
    );
  }
  await sql(
    t,
    `INSERT INTO product_vendors (product_id, vendor_id, is_primary, created_at) VALUES ('${SYNC}', 'v-sync', true, ${TS})`,
  );
  await sql(
    t,
    `INSERT INTO taxonomy_data_objects (id, slug, name, created_at, updated_at) VALUES ('do1', 'invoices', 'Invoices', ${TS}, ${TS})`,
  );
  // w-own: claimed by the connector's own vendor. Withdrawable.
  await sql(t, pairInsert('w-own', SYNC, A, B, 'v-sync', true));
  await sql(
    t,
    `INSERT INTO claims (id, connector_evidenced_pair_id, data_object_id, direction, created_at, updated_at) VALUES ('cl-own', 'w-own', 'do1', 'a_to_b', ${TS}, ${TS})`,
  );
  await sql(
    t,
    `INSERT INTO attestations (id, claim_id, source, created_at, updated_at) VALUES ('at-own', 'cl-own', 'aeci', ${TS}, ${TS})`,
  );
  // w-free: AECi-seeded and unclaimed. Covered by the pair flag the withdrawal implies.
  await sql(t, pairInsert('w-free', SYNC, A, B2, 'v-sync', false));
}

const footprint = async (t: TestDb) =>
  parseFootprint(
    (await t.get(
      buildFootprintSql(SYNC, { vendorHeldColumns: true, vendorHeldPairColumns: true }),
    )) as RawFootprintRow,
  );
const product = async (t: TestDb) =>
  (await t.get(
    `SELECT id, slug, name, promotion_status FROM products WHERE id = ?`,
    SYNC,
  )) as ProductRow;
const planFor = async (
  t: TestDb,
  flags: { withdrawConnector?: boolean } = { withdrawConnector: true },
) =>
  buildDeleteStatements({
    product: await product(t),
    footprint: await footprint(t),
    auditId: 'audit-withdraw',
    now: NOW,
    deleteEvidencedPairs: true,
    ...flags,
  });
const apply = async (t: TestDb, statements: string[]) =>
  await t.transaction(async () => {
    for (const s of statements) await sql(t, s);
  });
const count = async (t: TestDb, from: string) =>
  ((await t.get(`SELECT count(*) AS n FROM ${from}`)) as { n: number }).n;

describe('the footprint and the refusals', () => {
  it('counts the pairs the connector delivers that its own vendor holds', async () => {
    const t = await makeTestDb();
    await seed(t);
    await sql(t, pairInsert('w-other', SYNC, B, B2, 'v-other', true));
    const fp = await footprint(t);
    expect(fp.vendorHeldEvidencedPairs).toBe(2);
    expect(fp.vendorHeldOwnConnectorPairs).toBe(1);
    expect(formatFootprintReport(await product(t), fp)).toMatch(
      /its own vendor holds \(WITHDRAW\)\s+1/,
    );
    t.dispose();
  });

  it('refuses by default, and names the flag for the pairs its own vendor holds', async () => {
    const t = await makeTestDb();
    await seed(t);
    const verdict = classifyRetraction(await footprint(t), { deleteEvidencedPairs: true });
    expect(verdict.safe).toBe(false);
    expect(verdict.refusals).toEqual([
      expect.stringContaining(
        `1 of them this product delivers and its own vendor holds: ${WITHDRAW_CONNECTOR_FLAG}`,
      ),
    ]);
    t.dispose();
  });

  it('with the flag, the pairs its own vendor holds are no longer a refusal', async () => {
    const t = await makeTestDb();
    await seed(t);
    const verdict = classifyRetraction(await footprint(t), { withdrawConnector: true });
    expect(verdict.refusals).toEqual([]);
    // The flag implies --delete-evidenced-pairs.
    expect(verdict.evidencedPairRefusal).toBeNull();
    expect(verdict.safe).toBe(true);
    t.dispose();
  });

  it('with the flag, a pair another vendor holds still refuses', async () => {
    const t = await makeTestDb();
    await seed(t);
    await sql(t, pairInsert('w-other', SYNC, B, B2, 'v-other', true));
    const verdict = classifyRetraction(await footprint(t), { withdrawConnector: true });
    expect(verdict.refusals).toEqual([
      expect.stringMatching(/^1 vendor-held connector-evidenced pair\(s\)/),
    ]);
    t.dispose();
  });

  it('with the flag, a held pair where this product is an endpoint still refuses', async () => {
    const t = await makeTestDb();
    await seed(t);
    await sql(
      t,
      `INSERT INTO products (id, slug, name, product_role, created_at, updated_at) VALUES ('prod-hub', 'hub', 'hub', 'connector', ${TS}, ${TS})`,
    );
    await sql(t, pairInsert('w-endpoint', 'prod-hub', B, SYNC, 'v-sync', true));
    expect(classifyRetraction(await footprint(t), { withdrawConnector: true }).safe).toBe(false);
    t.dispose();
  });

  it('with the flag, a connector catalogue still refuses', async () => {
    const t = await makeTestDb();
    await seed(t);
    await sql(
      t,
      `INSERT INTO connector_catalogs (id, connector_product_id, created_at, updated_at) VALUES ('recCat1', '${SYNC}', ${TS}, ${TS})`,
    );
    const verdict = classifyRetraction(await footprint(t), { withdrawConnector: true });
    expect(verdict.refusals).toEqual([expect.stringMatching(/connector catalogue/)]);
    t.dispose();
  });
});

describe('the dry-run listing', () => {
  it('lists every pair the run would delete, with its role and hold, in id order', async () => {
    const t = await makeTestDb();
    await seed(t);
    const rows = (await t.all(buildConnectorPairListingSql(SYNC))) as ConnectorPairListingRow[];
    expect(rows.map((r) => [r.id, r.role, r.claims])).toEqual([
      ['w-free', 'connector', 0],
      ['w-own', 'connector', 1],
    ]);
    const text = formatConnectorPairListing(rows);
    expect(text).toContain('Pairs this run would delete (2):');
    expect(text).toContain(
      `w-own  ${A} ↔ ${B} via ${SYNC}  [connector; claimed 2026-11-01T00:00:00.000Z; builder v-sync; 1 claim(s)]`,
    );
    expect(text).toMatch(/w-free .*unclaimed/);
    t.dispose();
  });

  it('says none when there is nothing to delete', () => {
    expect(formatConnectorPairListing([])).toBe('Pairs this run would delete: none.');
  });
});

describe('the withdrawal plan', () => {
  it('deletes the connector, its pairs, their claims and attestations, with tombstones', async () => {
    const t = await makeTestDb();
    await seed(t);
    await apply(t, await planFor(t));
    expect(await count(t, `products WHERE id = '${SYNC}'`)).toBe(0);
    expect(await count(t, 'connector_evidenced_pairs')).toBe(0);
    expect(await count(t, 'claims')).toBe(0);
    expect(await count(t, 'attestations')).toBe(0);
    const tomb = (await t.get(
      `SELECT before_state, metadata FROM audit_log WHERE action = 'integration.deleted' AND entity_id = 'w-own'`,
    )) as { before_state: string; metadata: string };
    expect(JSON.parse(tomb.before_state)).toMatchObject({
      table: 'connector_evidenced_pairs',
      row: {
        id: 'w-own',
        built_by_vendor_id: 'v-sync',
        claimed_at: '2026-11-01T00:00:00.000Z',
        origin: 'aeci',
      },
      cascade: { claims: 1, attestations: 1 },
    });
    expect(JSON.parse(tomb.metadata)).toMatchObject({
      reason: 'connector product withdrawn',
      delete_evidenced_pairs: true,
      withdraw_connector: true,
    });
    expect(await count(t, `audit_log WHERE action = 'product.deleted'`)).toBe(1);
    t.dispose();
  });

  it('still aborts before any write when another vendor claims a pair after the dry run', async () => {
    const t = await makeTestDb();
    await seed(t);
    await sql(t, pairInsert('w-late', SYNC, B, B2, 'v-other', false));
    const statements = await planFor(t);
    expect(statements[0]).toContain(RETRACT_VENDOR_HELD_TOKEN);
    await sql(t, `UPDATE connector_evidenced_pairs SET claimed_at = ${TS} WHERE id = 'w-late'`);
    await expect(apply(t, statements)).rejects.toSatisfy((e) =>
      isAbortError(e, RETRACT_VENDOR_HELD_TOKEN),
    );
    expect(await count(t, 'connector_evidenced_pairs')).toBe(3);
    expect(await count(t, 'audit_log')).toBe(0);
    t.dispose();
  });

  it('does not abort when the connector vendor claims one more of its pairs after the dry run', async () => {
    const t = await makeTestDb();
    await seed(t);
    const statements = await planFor(t);
    await sql(t, `UPDATE connector_evidenced_pairs SET claimed_at = ${TS} WHERE id = 'w-free'`);
    await apply(t, statements);
    expect(await count(t, 'connector_evidenced_pairs')).toBe(0);
    t.dispose();
  });

  it('without the flag the plan keeps every held pair out, as before', async () => {
    const t = await makeTestDb();
    await seed(t);
    await expect(planFor(t, {}).then((plan) => apply(t, plan))).rejects.toSatisfy((e) =>
      isAbortError(e, RETRACT_VENDOR_HELD_TOKEN),
    );
    expect(await count(t, 'connector_evidenced_pairs')).toBe(2);
    t.dispose();
  });
});

describe('the endpoints the withdrawal touches (AECI-2249)', () => {
  const AHEAD = '2999-01-01T00:00:00.000Z';
  const scopeOf = async (t: TestDb) =>
    parseEdgeScope(
      (await t.all(buildEdgeScopeSql(SYNC, { includePairs: true }))) as EdgeScopeRow[],
    );
  const products = async (t: TestDb) =>
    Object.fromEntries(
      (
        (await t.all(`SELECT id, integration_count, updated_at FROM products`)) as Array<{
          id: string;
          integration_count: number;
          updated_at: string;
        }>
      ).map((r) => [r.id, r]),
    );

  it('reads the pairs to de-index and every endpoint but the connector itself', async () => {
    const t = await makeTestDb();
    await seed(t);
    expect(await scopeOf(t)).toEqual({
      integrationIds: [],
      pairIds: ['w-free', 'w-own'],
      recountProductIds: [A, B, B2],
    });
    t.dispose();
  });

  it('recomputes each endpoint count and stamps it past the products watermark', async () => {
    const t = await makeTestDb();
    await seed(t);
    // The stored counts before the run: A carries both pairs, B and B2 one each.
    await sql(t, `UPDATE products SET integration_count = 2 WHERE id = '${A}'`);
    await sql(t, `UPDATE products SET integration_count = 1 WHERE id IN ('${B}', '${B2}')`);
    await t.run(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES (?, ?, ?)`,
      'algolia_sync_watermark',
      JSON.stringify({ products: AHEAD, vendors: AHEAD }),
      AHEAD,
    );
    const scope = await scopeOf(t);
    expect(scope.recountProductIds).not.toContain(SYNC);
    const statements = buildDeleteStatements({
      product: await product(t),
      footprint: await footprint(t),
      auditId: 'audit-withdraw',
      now: NOW,
      withdrawConnector: true,
      recount: { productIds: scope.recountProductIds, recomputeSql: recomputeSql() },
    });
    await apply(t, statements);
    const after = await products(t);
    expect(after[SYNC]).toBeUndefined();
    for (const id of [A, B, B2]) {
      expect(after[id]!.integration_count, id).toBe(0);
      expect(after[id]!.updated_at, id).toBe('2999-01-01T00:00:00.001Z');
    }
    t.dispose();
  });
});
