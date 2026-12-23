/**
 * The prune engine (AECI-2637, ported from the `apps/datatool` prune spec) on the
 * Postgres test harness, with the real baseline schema, so the keys and CHECK
 * constraints are the production ones.
 *
 * The fixture builds a TWIN pair: two integration rows with the same (source, target,
 * mechanism_name), one survivor and one orphan, since every guard is defined relative
 * to that twin.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTestDb, type TestDb } from '../test/d1';
import {
  acknowledgmentProblem,
  MAX_PRUNE_IDS,
  NOT_VENDOR_HELD_SQL,
  parseAcknowledgedGuards,
  parseIds,
  pgLiteral,
  PRUNE_GUARD_NAMES,
  PRUNE_THREAD_CLOSE_SOURCE,
  pruneExecute,
  prunePlan,
} from './prune-integrations';

const TS = '2026-01-01T00:00:00.000Z';
const SURVIVOR = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORPHAN = 'bbbbbbbb-0000-4000-8000-000000000002';

/** Two promoted products joined by a survivor and its orphan twin, each with one claim
 *  and one attestation. `integration_count` starts at 2, the pre-prune (wrong) value. */
async function seedTwins(t: TestDb): Promise<void> {
  await t.run(
    "INSERT INTO products (id, slug, name, promotion_status, integration_count, created_at, updated_at) VALUES ('prod-1','procore','Procore','promoted',2,?,?), ('prod-2','smartsheet','Smartsheet','promoted',2,?,?)",
    TS,
    TS,
    TS,
    TS,
  );
  await t.run(
    "INSERT INTO taxonomy_data_objects (id, slug, name, display_order, created_at, updated_at) VALUES ('do-1','rfis','RFIs',10,?,?)",
    TS,
    TS,
  );
  for (const [id, name] of [
    [SURVIVOR, 'Survivor'],
    [ORPHAN, 'Orphan twin'],
  ] as const) {
    await t.run(
      `INSERT INTO integrations (id, name, source_product_id, target_product_id, mechanism_kind, mechanism_name, description, notes, created_at, updated_at)
       VALUES (?, ?, 'prod-1', 'prod-2', 'native', 'Procore Embedded Experience', 'a description', 'notes', ?, ?)`,
      id,
      name,
      TS,
      TS,
    );
  }
  for (const [claim, integration] of [
    ['claim-survivor', SURVIVOR],
    ['claim-orphan', ORPHAN],
  ] as const) {
    await t.run(
      "INSERT INTO claims (id, integration_id, data_object_id, direction, created_at, updated_at) VALUES (?, ?, 'do-1', 'a_to_b', ?, ?)",
      claim,
      integration,
      TS,
      TS,
    );
  }
  for (const [att, claim] of [
    ['att-survivor', 'claim-survivor'],
    ['att-orphan', 'claim-orphan'],
  ] as const) {
    await t.run(
      "INSERT INTO attestations (id, claim_id, source, asserted, created_at, updated_at) VALUES (?, ?, 'aeci', true, ?, ?)",
      att,
      claim,
      TS,
      TS,
    );
  }
}

async function count(t: TestDb, table: string): Promise<number> {
  const r = await t.get<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`);
  return r!.n;
}

describe('parseIds', () => {
  it('accepts a pasted blob across newlines and commas, lowercased and deduped', () => {
    expect(parseIds(`${SURVIVOR}\n${ORPHAN.toUpperCase()},  ${SURVIVOR}`)).toEqual([
      SURVIVOR,
      ORPHAN,
    ]);
    expect(parseIds([SURVIVOR])).toEqual([SURVIVOR]);
  });

  it('throws on a non-UUID, an empty list, or more than MAX_PRUNE_IDS', () => {
    expect(() => parseIds(`${SURVIVOR}\nnot-a-uuid`)).toThrow(/Not a UUID/);
    expect(() => parseIds('')).toThrow(/No integration ids/);
    const many = Array.from(
      { length: MAX_PRUNE_IDS + 1 },
      (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(() => parseIds(many)).toThrow(/Refusing to prune/);
  });
});

describe('parseAcknowledgedGuards and acknowledgmentProblem', () => {
  it('accepts an array or a blob, deduped, and throws on an unknown or mis-cased name', () => {
    expect(parseAcknowledgedGuards('orphansWithoutATwin, claimsUniqueToOrphans')).toEqual([
      'orphansWithoutATwin',
      'claimsUniqueToOrphans',
    ]);
    expect(parseAcknowledgedGuards(undefined)).toEqual([]);
    expect(() => parseAcknowledgedGuards(['orphansWithoutATwins'])).toThrow(/Not a guard name/);
    expect(() => parseAcknowledgedGuards(['orphanswithoutatwin'])).toThrow(/Not a guard name/);
  });

  it('needs an exact match and a reason of at least 20 characters', () => {
    expect(acknowledgmentProblem([], [], undefined)).toBeNull();
    expect(acknowledgmentProblem(['orphansWithoutATwin'], [], 'x'.repeat(30))).toMatch(
      /not exactly/,
    );
    expect(acknowledgmentProblem([], ['orphansWithoutATwin'], 'x'.repeat(30))).toMatch(
      /not exactly/,
    );
    expect(
      acknowledgmentProblem(['orphansWithoutATwin'], ['orphansWithoutATwin'], 'short'),
    ).toMatch(/--reason/);
    expect(
      acknowledgmentProblem(
        ['orphansWithoutATwin'],
        ['orphansWithoutATwin'],
        'curator retracted this edge upstream',
      ),
    ).toBeNull();
  });

  it('renders Postgres literals', () => {
    expect(pgLiteral(null)).toBe('NULL');
    expect(pgLiteral(true)).toBe('true');
    expect(pgLiteral(3)).toBe('3');
    expect(pgLiteral("O'Brien")).toBe("'O''Brien'");
    expect(pgLiteral({ a: 1 })).toBe(`'{"a":1}'`);
  });
});

describe('prunePlan', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
    await seedTwins(t);
  });
  afterEach(() => t.dispose());

  it('lists every guard the plan can report', async () => {
    const plan = await prunePlan(t.db, [ORPHAN]);
    expect(Object.keys(plan.guards).sort()).toEqual([...PRUNE_GUARD_NAMES].sort());
  });

  it('reports the footprint, clears all guards, and lists affected slugs for a real twin', async () => {
    const plan = await prunePlan(t.db, [ORPHAN]);
    expect(plan).toMatchObject({ requested: 1, found: 1, missing: [], blocked: [] });
    expect(plan.footprint).toEqual({ integrations: 1, claims: 1, attestations: 1 });
    expect(plan.guards).toEqual({
      claimsUniqueToOrphans: 0,
      orphansWithoutATwin: 0,
      orphansRicherThanTwin: 0,
    });
    expect(plan.affectedSlugs).toEqual(['procore', 'smartsheet']);
    expect(plan.rows[0]).toMatchObject({ sourceSlug: 'procore', targetSlug: 'smartsheet' });
  });

  it('emits rollback SQL parent to child, safe to re-run, without the generated column', async () => {
    const { rollbackSql } = await prunePlan(t.db, [ORPHAN]);
    const iAt = rollbackSql.indexOf('INSERT INTO "integrations"');
    const cAt = rollbackSql.indexOf('INSERT INTO "claims"');
    const aAt = rollbackSql.indexOf('INSERT INTO "attestations"');
    expect(iAt).toBeGreaterThan(-1);
    expect(iAt).toBeLessThan(cAt);
    expect(cAt).toBeLessThan(aAt);
    for (const line of rollbackSql.split('\n').filter((l) => l.startsWith('INSERT'))) {
      expect(line.endsWith('ON CONFLICT DO NOTHING;')).toBe(true);
    }
    expect(rollbackSql).not.toContain('"anchor_id"');
  });

  it('blocks when the orphan has no twin', async () => {
    await t.run('DELETE FROM integrations WHERE id = ?', SURVIVOR);
    const plan = await prunePlan(t.db, [ORPHAN]);
    expect(plan.guards.orphansWithoutATwin).toBe(1);
    expect(plan.blocked).toContain('orphansWithoutATwin');
  });

  it('blocks when a claim exists only on the orphan', async () => {
    await t.run('DELETE FROM claims WHERE id = ?', 'claim-survivor');
    const plan = await prunePlan(t.db, [ORPHAN]);
    expect(plan.guards.claimsUniqueToOrphans).toBe(1);
  });

  it('blocks when the orphan carries richer editorial content than its twin', async () => {
    await t.run(
      'UPDATE integrations SET description = ? WHERE id = ?',
      'a much longer, hand-written description',
      ORPHAN,
    );
    const plan = await prunePlan(t.db, [ORPHAN]);
    expect(plan.guards.orphansRicherThanTwin).toBe(1);
  });

  it('does not count a RETIRED twin as a surviving copy (AECI-1010)', async () => {
    await t.run(
      "UPDATE integrations SET claimed_at = ?, retired_at = ?, retired_by = 'owner' WHERE id = ?",
      TS,
      TS,
      SURVIVOR,
    );
    await t.run(
      'UPDATE integrations SET description = ? WHERE id = ?',
      'a much longer, hand-written description',
      ORPHAN,
    );
    const plan = await prunePlan(t.db, [ORPHAN]);
    expect(plan.guards).toEqual({
      claimsUniqueToOrphans: 1,
      orphansWithoutATwin: 1,
      orphansRicherThanTwin: 0,
    });
  });

  it('lists vendor-held ids: claimed, or created by a vendor (AECI-1005)', async () => {
    expect((await prunePlan(t.db, [ORPHAN])).vendorHeld).toEqual([]);
    await t.run('UPDATE integrations SET claimed_at = ? WHERE id = ?', TS, ORPHAN);
    expect((await prunePlan(t.db, [ORPHAN])).vendorHeld).toEqual([ORPHAN]);
    await t.run(
      "UPDATE integrations SET claimed_at = NULL, origin = 'vendor' WHERE id = ?",
      ORPHAN,
    );
    expect((await prunePlan(t.db, [ORPHAN])).vendorHeld).toEqual([ORPHAN]);
  });

  it('refuses an id that names a vendor-held connector-evidenced pair (AECI-1088)', async () => {
    await t.run(
      "INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES ('prod-c','agave','Agave','promoted',?,?)",
      TS,
      TS,
    );
    const pair = 'dddddddd-0000-4000-8000-000000000004';
    await t.run(
      `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, claimed_at, created_at, updated_at)
       VALUES (?, 'prod-c', 'prod-1', 'prod-2', ?, ?, ?)`,
      pair,
      TS,
      TS,
      TS,
    );
    expect((await prunePlan(t.db, [ORPHAN, pair])).vendorHeld).toEqual([pair]);
    await t.run('UPDATE connector_evidenced_pairs SET claimed_at = NULL WHERE id = ?', pair);
    expect((await prunePlan(t.db, [ORPHAN, pair])).vendorHeld).toEqual([]);
  });

  it('reports unmatched ids as missing instead of failing', async () => {
    const ghost = 'cccccccc-0000-4000-8000-000000000003';
    const plan = await prunePlan(t.db, [ORPHAN, ghost]);
    expect(plan.found).toBe(1);
    expect(plan.missing).toEqual([ghost]);
  });
});

describe('pruneExecute', () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await makeTestDb();
    await seedTwins(t);
  });
  afterEach(() => t.dispose());

  it('detaches and closes the private thread on a pruned claim (AECI-1542, §15.5)', async () => {
    await t.run(
      "INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v-a','va','A',?,?), ('v-b','vb','B',?,?)",
      TS,
      TS,
      TS,
      TS,
    );
    for (const [id, claim] of [
      ['thread-orphan', 'claim-orphan'],
      ['thread-survivor', 'claim-survivor'],
    ] as const) {
      await t.run(
        "INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, created_at) VALUES (?, ?, 'v-a', 'v-b', ?)",
        id,
        claim,
        TS,
      );
    }
    await t.run(
      "INSERT INTO claim_thread_messages (id, thread_id, author_vendor_id, body, created_at) VALUES ('m-1', 'thread-orphan', 'v-a', 'private text', ?)",
      TS,
    );

    const plan = await prunePlan(t.db, [ORPHAN]);
    await pruneExecute(t.db, [ORPHAN], plan.affectedProductIds);

    const rows = await t.all<Record<string, unknown>>(
      'SELECT id, claim_id, anchor_snapshot, closed_at, closed_reason FROM claim_threads ORDER BY id',
    );
    expect(rows[0]).toMatchObject({
      id: 'thread-orphan',
      claim_id: null,
      closed_reason: 'claim_removed',
    });
    expect(JSON.parse(String(rows[0]!.anchor_snapshot))).toEqual({
      anchorId: ORPHAN,
      dataObjectId: 'do-1',
    });
    expect(rows[0]!.closed_at).not.toBeNull();
    expect(rows[1]).toMatchObject({
      id: 'thread-survivor',
      claim_id: 'claim-survivor',
      closed_at: null,
    });
    expect(await t.all('SELECT id FROM claim_thread_messages')).toEqual([{ id: 'm-1' }]);

    const audits = await t.all<Record<string, string>>(
      "SELECT entity_type, entity_id, after_state, metadata FROM audit_log WHERE action = 'thread.closed'",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entity_type: 'claim_thread', entity_id: 'thread-orphan' });
    expect(JSON.parse(audits[0]!.after_state!)).toEqual({
      closedAt: rows[0]!.closed_at,
      closedReason: 'claim_removed',
    });
    expect(JSON.parse(audits[0]!.metadata!)).toMatchObject({
      source: PRUNE_THREAD_CLOSE_SOURCE,
      claimId: 'claim-orphan',
      closedReason: 'claim_removed',
    });
    expect(audits[0]!.after_state).not.toContain('private text');

    // AECI-1548: both companies are told, only of the thread that was open.
    const notices = await t.all<{ entity_id: string; vendor_id: string }>(
      "SELECT entity_id, vendor_id FROM audit_log WHERE action = 'notification.sent' ORDER BY vendor_id",
    );
    expect(notices.map((n) => [n.entity_id, n.vendor_id])).toEqual([
      ['thread-orphan', 'v-a'],
      ['thread-orphan', 'v-b'],
    ]);
  });

  it('deletes child to parent, leaves the twin intact, and repairs integration_count', async () => {
    const plan = await prunePlan(t.db, [ORPHAN]);
    const result = await pruneExecute(t.db, [ORPHAN], plan.affectedProductIds);

    expect(result.deleted).toEqual({ integrations: 1, claims: 1, attestations: 1 });
    expect(result.remaining.integrations).toBe(1);
    expect(await t.all('SELECT id FROM integrations')).toEqual([{ id: SURVIVOR }]);
    expect(await t.all('SELECT id FROM claims')).toEqual([{ id: 'claim-survivor' }]);
    expect(await t.all('SELECT id FROM attestations')).toEqual([{ id: 'att-survivor' }]);
    expect(result.recounted).toEqual([
      { productId: 'prod-1', from: 2, to: 1 },
      { productId: 'prod-2', from: 2, to: 1 },
    ]);
  });

  it('recomputes the stored taxonomy term counts in the same batch (AECI-2257)', async () => {
    await t.run(
      "INSERT INTO taxonomy_categories (id, slug, name, integration_count, created_at, updated_at) VALUES ('cat-1', 'pm', 'PM', 2, ?, ?)",
      TS,
      TS,
    );
    await t.run(
      "INSERT INTO product_categories (product_id, category_id, created_at) VALUES ('prod-1', 'cat-1', ?)",
      TS,
    );
    const plan = await prunePlan(t.db, [ORPHAN]);
    await pruneExecute(t.db, [ORPHAN], plan.affectedProductIds);
    expect(
      await t.get("SELECT integration_count AS c FROM taxonomy_categories WHERE id = 'cat-1'"),
    ).toEqual({ c: 1 });
  });

  it('the recount counts a live evidenced pair and drops a retired one (AECI-1091)', async () => {
    await t.run(
      "INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES ('prod-c','agave','Agave','promoted',?,?), ('prod-d','workato','Workato','promoted',?,?)",
      TS,
      TS,
      TS,
      TS,
    );
    await t.run(
      `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, claimed_at, retired_at, retired_by, created_at, updated_at)
       VALUES ('pair-live', 'prod-c', 'prod-1', 'prod-2', NULL, NULL, NULL, ?, ?),
              ('pair-retired', 'prod-d', 'prod-1', 'prod-2', ?, ?, 'owner', ?, ?)`,
      TS,
      TS,
      TS,
      TS,
      TS,
      TS,
    );
    const plan = await prunePlan(t.db, [ORPHAN]);
    await pruneExecute(t.db, [ORPHAN], plan.affectedProductIds);
    expect(
      await t.all(
        "SELECT slug, integration_count AS c FROM products WHERE id IN ('prod-1','prod-2') ORDER BY slug",
      ),
    ).toEqual([
      { slug: 'procore', c: 2 },
      { slug: 'smartsheet', c: 2 },
    ]);
  });

  it('refuses a vendor-held id even when called without the plan (AECI-1005)', async () => {
    const plan = await prunePlan(t.db, [ORPHAN]);
    await t.run('UPDATE integrations SET claimed_at = ? WHERE id = ?', TS, ORPHAN);
    await expect(pruneExecute(t.db, [ORPHAN], plan.affectedProductIds)).rejects.toThrow(
      /vendor-held/,
    );
    expect(await count(t, 'integrations')).toBe(2);
  });

  it('re-asserts "not vendor-held" inside the DELETE itself (AECI-1005 review)', async () => {
    await t.run('UPDATE integrations SET claimed_at = ? WHERE id = ?', TS, ORPHAN);
    await t.run(`DELETE FROM integrations WHERE id = ?${NOT_VENDOR_HELD_SQL}`, ORPHAN);
    expect(await count(t, 'integrations')).toBe(2);
  });

  it('produces rollback SQL that restores the deleted rows verbatim, quotes included', async () => {
    await t.run('UPDATE integrations SET name = ? WHERE id = ?', "O'Brien's sync", ORPHAN);
    const plan = await prunePlan(t.db, [ORPHAN]);
    await pruneExecute(t.db, [ORPHAN], plan.affectedProductIds);
    expect(await count(t, 'integrations')).toBe(1);

    const replay = (script: string) => t['exec'](script);
    await replay(plan.rollbackSql);
    // A second replay is a no-op.
    await replay(plan.rollbackSql);

    expect(await count(t, 'integrations')).toBe(2);
    expect(await count(t, 'claims')).toBe(2);
    expect(await count(t, 'attestations')).toBe(2);
    expect(await t.get('SELECT name, description FROM integrations WHERE id = ?', ORPHAN)).toEqual({
      name: "O'Brien's sync",
      description: 'a description',
    });
    expect(await t.get("SELECT anchor_id FROM claims WHERE id = 'claim-orphan'")).toEqual({
      anchor_id: ORPHAN,
    });
  });
});
