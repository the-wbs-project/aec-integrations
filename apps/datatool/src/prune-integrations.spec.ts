/**
 * Prune-orphaned-integrations engine specs. Run against the real-SQLite shim
 * (`test/d1.ts`) with the actual apps/api migrations applied, so the FK cascades
 * and CHECK constraints under test are the production ones, not a mock.
 *
 * The fixture deliberately builds a TWIN pair — two integration rows with the
 * same (source, target, mechanism_name), one "surviving" and one "orphan" — since
 * every guard is defined relative to that twin.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_PRUNE_IDS,
  notVendorHeldClause,
  parseAcknowledgedGuards,
  parseIds,
  PRUNE_GUARD_NAMES,
  pruneExecute,
  prunePlan,
} from './prune-integrations';
import { makeShimDb, type ShimHandle } from './test/d1';

const TS = '2026-01-01T00:00:00.000Z';

const SURVIVOR = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORPHAN = 'bbbbbbbb-0000-4000-8000-000000000002';

/**
 * Two promoted products joined by TWO identical integration rows (a survivor and
 * its orphan twin), each carrying one claim + one attestation.
 * `integration_count` is seeded at 2 per product — the pre-prune (wrong) value.
 */
function seedTwins(raw: Database.Database): void {
  raw
    .prepare(
      "INSERT INTO products (id, slug, name, promotion_status, integration_count, created_at, updated_at) VALUES ('prod-1','procore','Procore','promoted',2,?,?)",
    )
    .run(TS, TS);
  raw
    .prepare(
      "INSERT INTO products (id, slug, name, promotion_status, integration_count, created_at, updated_at) VALUES ('prod-2','smartsheet','Smartsheet','promoted',2,?,?)",
    )
    .run(TS, TS);
  raw
    .prepare(
      "INSERT INTO taxonomy_data_objects (id, slug, name, display_order, created_at, updated_at) VALUES ('do-1','rfis','RFIs',10,?,?)",
    )
    .run(TS, TS);

  const ins = raw.prepare(
    `INSERT INTO integrations (id, name, source_product_id, target_product_id, mechanism_kind, mechanism_name, description, notes, created_at, updated_at)
     VALUES (?, ?, 'prod-1', 'prod-2', 'native', 'Procore Embedded Experience', ?, ?, ?, ?)`,
  );
  ins.run(SURVIVOR, 'Survivor', 'a description', 'notes', TS, TS);
  ins.run(ORPHAN, 'Orphan twin', 'a description', 'notes', TS, TS);

  const claim = raw.prepare(
    "INSERT INTO claims (id, integration_id, data_object_id, direction, created_at, updated_at) VALUES (?, ?, 'do-1', 'a_to_b', ?, ?)",
  );
  claim.run('claim-survivor', SURVIVOR, TS, TS);
  claim.run('claim-orphan', ORPHAN, TS, TS);

  const att = raw.prepare(
    "INSERT INTO attestations (id, claim_id, source, asserted, created_at, updated_at) VALUES (?, ?, 'aeci', 1, ?, ?)",
  );
  att.run('att-survivor', 'claim-survivor', TS, TS);
  att.run('att-orphan', 'claim-orphan', TS, TS);
}

describe('parseIds', () => {
  it('accepts a pasted blob across newlines and commas, lowercased and deduped', () => {
    expect(parseIds(`${SURVIVOR}\n${ORPHAN.toUpperCase()},  ${SURVIVOR}`)).toEqual([
      SURVIVOR,
      ORPHAN,
    ]);
  });

  it('accepts a JSON array', () => {
    expect(parseIds([SURVIVOR])).toEqual([SURVIVOR]);
  });

  it('throws on a non-UUID rather than silently dropping it', () => {
    // Silently skipping a typo would shrink the set the operator thinks they reviewed.
    expect(() => parseIds(`${SURVIVOR}\nnot-a-uuid`)).toThrow(/Not a UUID/);
  });

  it('throws on an empty list', () => {
    expect(() => parseIds('')).toThrow(/No integration ids/);
    expect(() => parseIds(undefined)).toThrow(/No integration ids/);
  });

  it('refuses more than MAX_PRUNE_IDS', () => {
    const many = Array.from(
      { length: MAX_PRUNE_IDS + 1 },
      (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(() => parseIds(many)).toThrow(/Refusing to prune/);
  });
});

describe('parseAcknowledgedGuards', () => {
  it('accepts a JSON array and a pasted blob, deduped', () => {
    expect(parseAcknowledgedGuards(['orphansWithoutATwin'])).toEqual(['orphansWithoutATwin']);
    expect(parseAcknowledgedGuards('orphansWithoutATwin, claimsUniqueToOrphans')).toEqual([
      'orphansWithoutATwin',
      'claimsUniqueToOrphans',
    ]);
    expect(parseAcknowledgedGuards('orphansWithoutATwin orphansWithoutATwin')).toEqual([
      'orphansWithoutATwin',
    ]);
  });

  it('treats absent input as acknowledging nothing', () => {
    expect(parseAcknowledgedGuards(undefined)).toEqual([]);
    expect(parseAcknowledgedGuards('')).toEqual([]);
  });

  it('throws on an unknown name rather than silently dropping it', () => {
    // Dropping a typo would downgrade an intended override to "acknowledged
    // nothing", which then fails the exact-match rule for a misleading reason.
    expect(() => parseAcknowledgedGuards(['orphansWithoutATwins'])).toThrow(/Not a guard name/);
  });

  it('is case-sensitive — these are identifiers echoed from the plan, not free text', () => {
    expect(() => parseAcknowledgedGuards(['orphanswithoutatwin'])).toThrow(/Not a guard name/);
  });

  it('lists every guard the plan can report, so none is un-acknowledgeable', async () => {
    const h = await makeShimDb();
    try {
      seedTwins(h.raw);
      const plan = await prunePlan(h.db, [ORPHAN]);
      expect(Object.keys(plan.guards).sort()).toEqual([...PRUNE_GUARD_NAMES].sort());
    } finally {
      h.dispose();
    }
  });
});

describe('prunePlan', () => {
  let h: ShimHandle;
  beforeEach(async () => {
    h = await makeShimDb();
    seedTwins(h.raw);
  });
  afterEach(() => h.dispose());

  it('reports the footprint, clears all guards, and lists affected slugs for a real twin', async () => {
    const plan = await prunePlan(h.db, [ORPHAN]);

    expect(plan.requested).toBe(1);
    expect(plan.found).toBe(1);
    expect(plan.missing).toEqual([]);
    expect(plan.footprint).toEqual({ integrations: 1, claims: 1, attestations: 1 });
    expect(plan.guards).toEqual({
      claimsUniqueToOrphans: 0,
      orphansWithoutATwin: 0,
      orphansRicherThanTwin: 0,
    });
    expect(plan.blocked).toEqual([]);
    expect(plan.affectedSlugs).toEqual(['procore', 'smartsheet']);
    expect(plan.rows[0]).toMatchObject({ sourceSlug: 'procore', targetSlug: 'smartsheet' });
  });

  it('emits rollback SQL parent → child so a replay satisfies the FKs', async () => {
    const { rollbackSql } = await prunePlan(h.db, [ORPHAN]);

    const iAt = rollbackSql.indexOf('INSERT OR IGNORE INTO "integrations"');
    const cAt = rollbackSql.indexOf('INSERT OR IGNORE INTO "claims"');
    const aAt = rollbackSql.indexOf('INSERT OR IGNORE INTO "attestations"');
    expect(iAt).toBeGreaterThan(-1);
    expect(iAt).toBeLessThan(cAt);
    expect(cAt).toBeLessThan(aAt);
    // OR IGNORE keeps a partial replay safe to re-run.
    expect(rollbackSql).not.toMatch(/INSERT INTO/);
  });

  it('blocks when the orphan has no twin (it is the only copy, not a duplicate)', async () => {
    h.raw.prepare('DELETE FROM integrations WHERE id = ?').run(SURVIVOR);

    const plan = await prunePlan(h.db, [ORPHAN]);
    expect(plan.guards.orphansWithoutATwin).toBe(1);
    expect(plan.blocked).toContain('orphansWithoutATwin');
  });

  it('blocks when a claim exists only on the orphan (cascade would destroy curation)', async () => {
    h.raw.prepare('DELETE FROM claims WHERE id = ?').run('claim-survivor');

    const plan = await prunePlan(h.db, [ORPHAN]);
    expect(plan.guards.claimsUniqueToOrphans).toBe(1);
    expect(plan.blocked).toContain('claimsUniqueToOrphans');
  });

  it('blocks when the orphan carries richer editorial content than its twin', async () => {
    h.raw
      .prepare('UPDATE integrations SET description = ? WHERE id = ?')
      .run('a much longer, hand-written description', ORPHAN);

    const plan = await prunePlan(h.db, [ORPHAN]);
    expect(plan.guards.orphansRicherThanTwin).toBe(1);
    expect(plan.blocked).toContain('orphansRicherThanTwin');
  });

  it('does not count a RETIRED twin as a surviving copy (AECI-1010)', async () => {
    // A retired row is off the public record, so pruning the orphan would leave the
    // pair with no live copy, and its claims with no live twin to fall back on.
    h.raw
      .prepare('UPDATE integrations SET claimed_at = ?, retired_at = ? WHERE id = ?')
      .run(TS, TS, SURVIVOR);
    h.raw
      .prepare('UPDATE integrations SET description = ? WHERE id = ?')
      .run('a much longer, hand-written description', ORPHAN);

    const plan = await prunePlan(h.db, [ORPHAN]);
    expect(plan.guards).toEqual({
      claimsUniqueToOrphans: 1,
      orphansWithoutATwin: 1,
      orphansRicherThanTwin: 0,
    });
    expect(plan.blocked).toEqual(
      expect.arrayContaining(['orphansWithoutATwin', 'claimsUniqueToOrphans']),
    );
  });

  it('runs on a tier whose migrations lag, without retired_at (AECI-1010)', async () => {
    // The datatool is deployed by hand, so it can reach a database without 0044's
    // column. Naming it would fail the plan outright; the probe degrades instead.
    h.raw.exec('ALTER TABLE integrations DROP COLUMN retired_at');
    const plan = await prunePlan(h.db, [ORPHAN]);
    expect(plan.guards).toEqual({
      claimsUniqueToOrphans: 0,
      orphansWithoutATwin: 0,
      orphansRicherThanTwin: 0,
    });
  });

  it('lists vendor-held ids: claimed, or created by a vendor (AECI-1005)', async () => {
    expect((await prunePlan(h.db, [ORPHAN])).vendorHeld).toEqual([]);
    h.raw.prepare('UPDATE integrations SET claimed_at = ? WHERE id = ?').run(TS, ORPHAN);
    expect((await prunePlan(h.db, [ORPHAN])).vendorHeld).toEqual([ORPHAN]);
    h.raw
      .prepare(`UPDATE integrations SET claimed_at = NULL, origin = 'vendor' WHERE id = ?`)
      .run(ORPHAN);
    expect((await prunePlan(h.db, [ORPHAN])).vendorHeld).toEqual([ORPHAN]);
  });

  it('refuses an id that names a vendor-held connector-evidenced pair (AECI-1088)', async () => {
    h.raw
      .prepare(
        "INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES ('prod-c','agave','Agave','promoted',?,?)",
      )
      .run(TS, TS);
    const pair = 'dddddddd-0000-4000-8000-000000000004';
    h.raw
      .prepare(
        `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, claimed_at, created_at, updated_at)
         VALUES (?, 'prod-c', 'prod-1', 'prod-2', ?, ?, ?)`,
      )
      .run(pair, TS, TS, TS);
    const plan = await prunePlan(h.db, [ORPHAN, pair]);
    expect(plan.vendorHeld).toEqual([pair]);
    // An AECi-seeded pair is not held: it is only `missing` from `integrations`.
    h.raw.prepare('UPDATE connector_evidenced_pairs SET claimed_at = NULL WHERE id = ?').run(pair);
    expect((await prunePlan(h.db, [ORPHAN, pair])).vendorHeld).toEqual([]);
  });

  it('reports unmatched ids as missing instead of failing', async () => {
    const ghost = 'cccccccc-0000-4000-8000-000000000003';
    const plan = await prunePlan(h.db, [ORPHAN, ghost]);
    expect(plan.found).toBe(1);
    expect(plan.missing).toEqual([ghost]);
  });
});

describe('pruneExecute', () => {
  let h: ShimHandle;
  beforeEach(async () => {
    h = await makeShimDb();
    seedTwins(h.raw);
  });
  afterEach(() => h.dispose());

  it('detaches and closes the private thread on a pruned claim (AECI-1542, §15.5)', async () => {
    const vendor = h.raw.prepare(
      'INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    vendor.run('v-a', 'va', 'A', TS, TS);
    vendor.run('v-b', 'vb', 'B', TS, TS);
    const thread = h.raw.prepare(
      'INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    thread.run('thread-orphan', 'claim-orphan', 'v-a', 'v-b', TS);
    thread.run('thread-survivor', 'claim-survivor', 'v-a', 'v-b', TS);
    h.raw
      .prepare(
        "INSERT INTO claim_thread_messages (id, thread_id, author_vendor_id, body, created_at) VALUES ('m-1', 'thread-orphan', 'v-a', 'private text', ?)",
      )
      .run(TS);

    const plan = await prunePlan(h.db, [ORPHAN]);
    await pruneExecute(h.db, [ORPHAN], plan.affectedProductIds);

    const rows = h.raw
      .prepare(
        'SELECT id, claim_id, anchor_snapshot, closed_at, closed_reason FROM claim_threads ORDER BY id',
      )
      .all() as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({
      id: 'thread-orphan',
      claim_id: null,
      anchor_snapshot: JSON.stringify({ anchorId: ORPHAN, dataObjectId: 'do-1' }),
      closed_reason: 'claim_removed',
    });
    expect(rows[0]!.closed_at).not.toBeNull();
    // The survivor's thread is untouched.
    expect(rows[1]).toMatchObject({
      id: 'thread-survivor',
      claim_id: 'claim-survivor',
      closed_at: null,
    });
    // The messages stay.
    expect(h.raw.prepare('SELECT id FROM claim_thread_messages').all()).toEqual([{ id: 'm-1' }]);

    const audits = h.raw
      .prepare(
        "SELECT entity_type, entity_id, after_state, metadata FROM audit_log WHERE action = 'thread.closed'",
      )
      .all() as Array<Record<string, string>>;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entity_type: 'claim_thread', entity_id: 'thread-orphan' });
    expect(JSON.parse(audits[0]!.after_state!)).toEqual({
      closedAt: rows[0]!.closed_at,
      closedReason: 'claim_removed',
    });
    expect(JSON.parse(audits[0]!.metadata!)).toMatchObject({
      source: 'datatool-prune',
      claimId: 'claim-orphan',
      closedReason: 'claim_removed',
    });
    expect(audits[0]!.after_state).not.toContain('private text');

    // AECI-1548: both companies are told, only of the thread that was open.
    const notices = h.raw
      .prepare(
        "SELECT entity_id, vendor_id, metadata, created_at FROM audit_log WHERE action = 'notification.sent' ORDER BY vendor_id",
      )
      .all() as Array<Record<string, string>>;
    expect(notices.map((n) => [n.entity_id, n.vendor_id])).toEqual([
      ['thread-orphan', 'v-a'],
      ['thread-orphan', 'v-b'],
    ]);
    expect(notices.map((n) => JSON.parse(n.metadata!))).toEqual([
      {
        kind: 'thread_closed',
        notificationId: 'portal-thread-closed',
        vendorId: 'v-a',
        otherVendorId: 'v-b',
        otherVendorName: 'B',
        threadId: 'thread-orphan',
        claimId: 'claim-orphan',
        closedReason: 'claim_removed',
        dataObject: { slug: 'rfis', name: 'RFIs' },
      },
      {
        kind: 'thread_closed',
        notificationId: 'portal-thread-closed',
        vendorId: 'v-b',
        otherVendorId: 'v-a',
        otherVendorName: 'A',
        threadId: 'thread-orphan',
        claimId: 'claim-orphan',
        closedReason: 'claim_removed',
        dataObject: { slug: 'rfis', name: 'RFIs' },
      },
    ]);
    expect(notices[0]!.created_at).toBe(rows[0]!.closed_at);
  });

  it('deletes child → parent, leaves the twin intact, and repairs integration_count', async () => {
    const plan = await prunePlan(h.db, [ORPHAN]);
    const result = await pruneExecute(h.db, [ORPHAN], plan.affectedProductIds);

    expect(result.deleted).toEqual({ integrations: 1, claims: 1, attestations: 1 });
    expect(result.remaining.integrations).toBe(1);

    // The survivor and its whole claim chain are untouched.
    expect(h.raw.prepare('SELECT id FROM integrations').all()).toEqual([{ id: SURVIVOR }]);
    expect(h.raw.prepare('SELECT id FROM claims').all()).toEqual([{ id: 'claim-survivor' }]);
    expect(h.raw.prepare('SELECT id FROM attestations').all()).toEqual([{ id: 'att-survivor' }]);

    // The denormalized count is corrected as part of THIS operation — leaving it
    // to a follow-up CLI run is how drift ships to production.
    expect(result.recounted).toEqual(
      expect.arrayContaining([
        { productId: 'prod-1', from: 2, to: 1 },
        { productId: 'prod-2', from: 2, to: 1 },
      ]),
    );
    const counts = h.raw
      .prepare('SELECT slug, integration_count AS c FROM products ORDER BY slug')
      .all();
    expect(counts).toEqual([
      { slug: 'procore', c: 1 },
      { slug: 'smartsheet', c: 1 },
    ]);
  });

  it('the recount counts a live evidenced pair and drops a retired one (AECI-1091)', async () => {
    h.raw
      .prepare(
        "INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES ('prod-c','agave','Agave','promoted',?,?), ('prod-d','workato','Workato','promoted',?,?)",
      )
      .run(TS, TS, TS, TS);
    const pair = h.raw.prepare(
      `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, claimed_at, retired_at, retired_by, created_at, updated_at)
       VALUES (?, ?, 'prod-1', 'prod-2', ?, ?, ?, ?, ?)`,
    );
    pair.run('pair-live', 'prod-c', null, null, null, TS, TS);
    pair.run('pair-retired', 'prod-d', TS, TS, 'owner', TS, TS);

    const plan = await prunePlan(h.db, [ORPHAN]);
    await pruneExecute(h.db, [ORPHAN], plan.affectedProductIds);
    // Each endpoint: the surviving integration + the live pair. Not 3.
    const counts = h.raw
      .prepare(
        "SELECT slug, integration_count AS c FROM products WHERE id IN ('prod-1','prod-2') ORDER BY slug",
      )
      .all();
    expect(counts).toEqual([
      { slug: 'procore', c: 2 },
      { slug: 'smartsheet', c: 2 },
    ]);
  });

  it('runs on a tier whose pair table lacks retired_at (AECI-1091)', async () => {
    // 0049 can reach a tier later than 0044. The probe degrades the evidenced arm.
    h.raw.prepare('ALTER TABLE connector_evidenced_pairs DROP COLUMN retired_by').run();
    h.raw.prepare('ALTER TABLE connector_evidenced_pairs DROP COLUMN retired_at').run();
    const plan = await prunePlan(h.db, [ORPHAN]);
    const result = await pruneExecute(h.db, [ORPHAN], plan.affectedProductIds);
    expect(result.deleted.integrations).toBe(1);
  });

  it('refuses a vendor-held id even when called without the route (AECI-1005)', async () => {
    const plan = await prunePlan(h.db, [ORPHAN]);
    h.raw.prepare('UPDATE integrations SET claimed_at = ? WHERE id = ?').run(TS, ORPHAN);
    await expect(pruneExecute(h.db, [ORPHAN], plan.affectedProductIds)).rejects.toThrow(
      /vendor-held/,
    );
    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM integrations').get()).toEqual({ n: 2 });
  });

  it('re-asserts "not vendor-held" inside the DELETE itself (AECI-1005 review)', async () => {
    const clause = await notVendorHeldClause(h.db);
    expect(clause).toBe(` AND "claimed_at" IS NULL AND "origin" <> 'vendor'`);
    // A row claimed after the plan-time check survives a DELETE carrying the clause.
    h.raw.prepare('UPDATE integrations SET claimed_at = ? WHERE id = ?').run(TS, ORPHAN);
    h.raw.prepare(`DELETE FROM integrations WHERE id = ?${clause}`).run(ORPHAN);
    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM integrations').get()).toEqual({ n: 2 });
  });

  it('produces rollback SQL that restores the deleted rows verbatim', async () => {
    const plan = await prunePlan(h.db, [ORPHAN]);
    await pruneExecute(h.db, [ORPHAN], plan.affectedProductIds);
    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM integrations').get()).toEqual({ n: 1 });

    for (const stmt of plan.rollbackSql.split('\n').filter((l) => l.startsWith('INSERT'))) {
      h.raw.prepare(stmt).run();
    }

    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM integrations').get()).toEqual({ n: 2 });
    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM claims').get()).toEqual({ n: 2 });
    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM attestations').get()).toEqual({ n: 2 });
    const restored = h.raw
      .prepare('SELECT name, description FROM integrations WHERE id = ?')
      .get(ORPHAN);
    expect(restored).toEqual({ name: 'Orphan twin', description: 'a description' });
  });

  it('escapes quotes in rollback literals', async () => {
    h.raw.prepare('UPDATE integrations SET name = ? WHERE id = ?').run("O'Brien's sync", ORPHAN);

    const plan = await prunePlan(h.db, [ORPHAN]);
    await pruneExecute(h.db, [ORPHAN], plan.affectedProductIds);
    for (const stmt of plan.rollbackSql.split('\n').filter((l) => l.startsWith('INSERT'))) {
      h.raw.prepare(stmt).run();
    }

    expect(h.raw.prepare('SELECT name FROM integrations WHERE id = ?').get(ORPHAN)).toEqual({
      name: "O'Brien's sync",
    });
  });
});
