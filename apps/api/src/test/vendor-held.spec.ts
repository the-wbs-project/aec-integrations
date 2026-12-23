/**
 * The ops lanes' vendor-held rule (AECI-1005 / ADR 0035): the retraction consumer's
 * `vendor-held.mjs` and the strand audit's use of it through `classify.mjs`.
 *
 * Lives here for the reason `strand-classify.spec.ts` does: `scripts/ops/**` has no
 * test harness, and these modules are pure. Three things are pinned:
 *
 *   1. The plain-JS copy of the rule agrees with the API Worker's `isVendorHeld`.
 *   2. The DDL probe finds the 0044 columns on a migrated database and does NOT find
 *      them on a database that predates 0044, and the projection it builds runs on
 *      both. That is what keeps a daily audit green while production lags `main`.
 *   3. The consumer refuses a vendor-held row unless it is on HOLD, and the audit never
 *      reports one as source-gone.
 */

import { describe, expect, it } from 'vitest';

import { isVendorHeld as apiIsVendorHeld } from '../lib/integration-claims';
import {
  ddlHasColumn,
  guardedAnchorDeleteSql,
  isVendorHeld,
  notVendorHeldSql,
  tableDdlOrThrow,
  vendorHeldColumnsSql,
  vendorHeldRefusals,
  // @ts-expect-error — plain-ESM ops module, deliberately untyped.
} from '../../../../scripts/ops/2026-09-retraction-consumer/vendor-held.mjs';
import {
  classifyRows,
  evidencedPairEndpoints,
  evidencedPairEntry,
  integrationEndpoints,
  integrationEntry,
  // @ts-expect-error — plain-ESM ops module, deliberately untyped.
} from '../../../../scripts/ops/2026-09-stranded-row-audit/classify.mjs';
import { makeTestDb, type TestDb } from './d1';
import { catalogDdl } from './pg-catalog';

/** A tier before migration `0044` (on `integrations`) or `0049` (on
 *  `connector_evidenced_pairs`): the two vendor-held columns are gone. The harness clones
 *  a fresh database for the next test once the schema has changed. */
async function tierWithoutVendorHeld(
  table: 'integrations' | 'connector_evidenced_pairs',
): Promise<TestDb> {
  const t = await makeTestDb();
  await t.exec(`ALTER TABLE ${table} DROP COLUMN claimed_at CASCADE, DROP COLUMN origin CASCADE`);
  return t;
}

describe('isVendorHeld — the plain-JS copy agrees with the API Worker', () => {
  const cases = [
    { claimedAt: null, origin: 'aeci' },
    { claimedAt: '2026-09-21T00:00:00.000Z', origin: 'aeci' },
    { claimedAt: null, origin: 'vendor' },
    { claimedAt: '2026-09-21T00:00:00.000Z', origin: 'vendor' },
  ];
  it.each(cases)('%o', (row) => {
    expect(isVendorHeld(row)).toBe(apiIsVendorHeld(row));
    // And the snake-case spelling a raw `SELECT *` row carries.
    expect(isVendorHeld({ claimed_at: row.claimedAt, origin: row.origin })).toBe(
      apiIsVendorHeld(row),
    );
  });

  it('treats a row from a pre-0044 database (no such keys) as not held', () => {
    expect(isVendorHeld({ id: 'x' })).toBe(false);
  });
});

describe('the DDL probe', () => {
  it('finds both columns after 0044, and projects them', async () => {
    const t = await makeTestDb();
    try {
      const ddl = (await catalogDdl(t, 'integrations'))!;
      expect(ddlHasColumn(ddl, 'claimed_at')).toBe(true);
      expect(ddlHasColumn(ddl, 'origin')).toBe(true);
      const sql = vendorHeldColumnsSql('i', ddl);
      // Quoted: Postgres folds an unquoted `AS claimedAt` to `claimedat` (AECI-2636).
      expect(sql).toBe('i.claimed_at AS "claimedAt", i.origin AS origin');
      await expect(t.all(`SELECT ${sql} FROM integrations i`)).resolves.not.toThrow();
    } finally {
      t.dispose();
    }
  });

  it('finds neither before 0044, and projects NULLs that still run', async () => {
    const t = await tierWithoutVendorHeld('integrations');
    try {
      const ddl = (await catalogDdl(t, 'integrations'))!;
      expect(ddlHasColumn(ddl, 'claimed_at')).toBe(false);
      expect(ddlHasColumn(ddl, 'origin')).toBe(false);
      const sql = vendorHeldColumnsSql('i', ddl);
      expect(sql).toBe('NULL AS "claimedAt", NULL AS origin');
      await expect(t.all(`SELECT ${sql} FROM integrations i`)).resolves.not.toThrow();
    } finally {
      t.dispose();
    }
  });

  it('finds both on connector_evidenced_pairs after 0049, and neither before it (AECI-1088)', async () => {
    const t = await makeTestDb();
    try {
      const ddl = (await catalogDdl(t, 'connector_evidenced_pairs'))!;
      expect(vendorHeldColumnsSql('e', ddl)).toBe(
        'e.claimed_at AS "claimedAt", e.origin AS origin',
      );
    } finally {
      t.dispose();
    }
    const pre = await tierWithoutVendorHeld('connector_evidenced_pairs');
    try {
      const ddl = (await catalogDdl(pre, 'connector_evidenced_pairs'))!;
      expect(vendorHeldColumnsSql('e', ddl)).toBe('NULL AS "claimedAt", NULL AS origin');
    } finally {
      pre.dispose();
    }
  });

  it('does not mistake a name inside a CHECK for a column', () => {
    expect(ddlHasColumn('CREATE TABLE x (a text, CHECK ("origin" IN (\'a\')))', 'origin')).toBe(
      false,
    );
  });
});

describe('the retraction consumer refuses vendor-held rows', () => {
  const item = (id: string, row: Record<string, unknown>) => ({
    entry: { supabaseId: id },
    table: 'integrations',
    row,
  });
  const live = [
    item('a', { claimedAt: null, origin: 'aeci' }),
    item('b', { claimedAt: '2026-09-21T00:00:00.000Z', origin: 'aeci' }),
    item('c', { claimedAt: null, origin: 'vendor' }),
  ];

  it('names every vendor-held row in the cohort', () => {
    expect(
      vendorHeldRefusals(live).map((i: { entry: { supabaseId: string } }) => i.entry.supabaseId),
    ).toEqual(['b', 'c']);
  });

  it('lets a HELD vendor-held row through, because HOLD never deletes or confirms', () => {
    expect(
      vendorHeldRefusals(live, { b: 'owner claimed it' }).map(
        (i: { entry: { supabaseId: string } }) => i.entry.supabaseId,
      ),
    ).toEqual(['c']);
  });
});

describe('the strand audit never reports a vendor-held row as source-gone', () => {
  const row = (id: string, extra: Record<string, unknown>) => ({
    id,
    name: id,
    mechanism_kind: 'native',
    source_product_id: 'p1',
    target_product_id: 'p2',
    built_by_vendor_id: null,
    powered_by_product_id: null,
    claim_count: 0,
    attestation_count: 0,
    ...extra,
  });
  const deps = { slugOf: (id: string) => id, promotedOf: () => true };

  it('buckets it as vendorHeld, and still reports the AECi-seeded orphan beside it', () => {
    const out = classifyRows({
      rows: [
        row('seeded-orphan', { claimedAt: null, origin: 'aeci' }),
        row('claimed', { claimedAt: '2026-09-21T00:00:00.000Z', origin: 'aeci' }),
        row('vendor-created', { claimedAt: null, origin: 'vendor' }),
      ],
      entryFor: integrationEntry,
      claimedIds: new Set<string>(),
      strandedProductIds: new Set<string>(),
      strandedVendorIds: new Set<string>(),
      endpointsOf: integrationEndpoints,
      deps,
    });
    expect(out.sourceGone.map((e: { id: string }) => e.id)).toEqual(['seeded-orphan']);
    expect(out.vendorHeld.map((e: { id: string }) => e.id)).toEqual(['claimed', 'vendor-created']);
  });

  it('still reports a stranded ENDPOINT on a vendor-held row, marked so nobody deletes the edge', () => {
    const out = classifyRows({
      rows: [row('claimed', { claimedAt: '2026-09-21T00:00:00.000Z', origin: 'aeci' })],
      entryFor: integrationEntry,
      claimedIds: new Set(['claimed']),
      strandedProductIds: new Set(['p2']),
      strandedVendorIds: new Set<string>(),
      endpointsOf: integrationEndpoints,
      deps,
    });
    expect(out.endpointStranded).toEqual([
      expect.objectContaining({ id: 'claimed', vendorHeld: true }),
    ]);
  });
});

describe('an empty table-definition read is could-not-check (AECI-1005 review)', () => {
  it('throws rather than falling back to an empty definition', () => {
    expect(() => tableDdlOrThrow([], 'integrations')).toThrow(/could not read/);
    expect(() => tableDdlOrThrow([{ sql: '' }], 'integrations')).toThrow(/could not read/);
    expect(() => tableDdlOrThrow(undefined, 'integrations')).toThrow(/could not read/);
    expect(tableDdlOrThrow([{ sql: 'CREATE TABLE x (a text)' }], 'x')).toBe(
      'CREATE TABLE x (a text)',
    );
  });
});

describe('the consumer DELETE re-checks vendor-held at write time (AECI-1005 review)', () => {
  it('keeps a row claimed after the plan, and is a no-op clause before 0044', async () => {
    const t = await makeTestDb();
    try {
      const ddl = (await catalogDdl(t, 'integrations'))!;
      const clause = notVendorHeldSql(ddl);
      expect(clause).toBe(` AND "claimed_at" IS NULL AND "origin" <> 'vendor'`);
      const now = '2026-09-22T00:00:00.000Z';
      for (const [id, slug] of [
        ['p1', 'a'],
        ['p2', 'b'],
      ]) {
        await t.run(
          `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
          id,
          slug,
          slug,
          now,
          now,
        );
      }
      await t.run(
        `INSERT INTO integrations (id, source_product_id, target_product_id, claimed_at, created_at, updated_at)
             VALUES ('i1', 'p1', 'p2', ?, ?, ?)`,
        now,
        now,
        now,
      );
      await t.run(`DELETE FROM integrations WHERE id IN ('i1')${clause}`);
      expect(await t.get('SELECT count(*) AS n FROM integrations')).toEqual({ n: 1 });
    } finally {
      t.dispose();
    }
    const pre = await tierWithoutVendorHeld('integrations');
    try {
      const ddl = (await catalogDdl(pre, 'integrations'))!;
      expect(notVendorHeldSql(ddl)).toBe('');
    } finally {
      pre.dispose();
    }
  });
});

describe('the consumer DELETEs on connector_evidenced_pairs keep vendor-held pairs (AECI-1088)', () => {
  const NOW = '2026-09-23T00:00:00.000Z';

  it('deletes an AECi-seeded pair with its children and keeps a claimed and a vendor-created one', async () => {
    const t = await makeTestDb();
    try {
      const run = async (sql: string, ...args: unknown[]) => await t.run(sql, ...args);
      for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'c']) {
        await run(
          `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
          id,
          id,
          id,
          NOW,
          NOW,
        );
      }
      await run(
        `INSERT INTO taxonomy_data_objects (id, slug, name, display_order, created_at, updated_at)
           VALUES ('do1','rfis','RFIs',10,?,?)`,
        NOW,
        NOW,
      );
      const pair = async (id: string, a: string, claimedAt: string | null, origin: string) => {
        await run(
          `INSERT INTO connector_evidenced_pairs
             (id, connector_product_id, product_a_id, product_b_id, claimed_at, origin, created_at, updated_at)
           VALUES (?, 'c', ?, 'p5', ?, ?, ?, ?)`,
          id,
          a,
          claimedAt,
          origin,
          NOW,
          NOW,
        );
        await run(
          `INSERT INTO claims (id, connector_evidenced_pair_id, data_object_id, direction, created_at, updated_at)
             VALUES (?, ?, 'do1', 'a_to_b', ?, ?)`,
          `claim-${id}`,
          id,
          NOW,
          NOW,
        );
        await run(
          `INSERT INTO attestations (id, claim_id, source, asserted, created_at, updated_at)
             VALUES (?, ?, 'aeci', true, ?, ?)`,
          `att-${id}`,
          `claim-${id}`,
          NOW,
          NOW,
        );
      };
      await pair('seeded', 'p1', null, 'aeci');
      await pair('claimed', 'p2', NOW, 'aeci');
      await pair('vendor', 'p3', null, 'vendor');

      const ddl = (await catalogDdl(t, 'connector_evidenced_pairs'))!;
      const statements = guardedAnchorDeleteSql({
        table: 'connector_evidenced_pairs',
        anchorColumn: 'connector_evidenced_pair_id',
        ph: `'seeded', 'claimed', 'vendor'`,
        keep: notVendorHeldSql(ddl),
      });
      for (const statement of statements) await t.run(statement);

      const ids = async (table: string) =>
        ((await t.all(`SELECT id FROM ${table} ORDER BY id`)) as { id: string }[]).map((r) => r.id);
      expect(await ids('connector_evidenced_pairs')).toEqual(['claimed', 'vendor']);
      expect(await ids('claims')).toEqual(['claim-claimed', 'claim-vendor']);
      expect(await ids('attestations')).toEqual(['att-claimed', 'att-vendor']);
    } finally {
      t.dispose();
    }
  });

  it('renders the integrations DELETEs exactly as before the helper existed', () => {
    const keep = ` AND "claimed_at" IS NULL AND "origin" <> 'vendor'`;
    expect(
      guardedAnchorDeleteSql({
        table: 'integrations',
        anchorColumn: 'integration_id',
        ph: `'a'`,
        keep,
      }),
    ).toEqual([
      `DELETE FROM attestations WHERE claim_id IN (SELECT id FROM claims WHERE integration_id IN (SELECT id FROM integrations WHERE id IN ('a')${keep}));`,
      `DELETE FROM claims WHERE integration_id IN (SELECT id FROM integrations WHERE id IN ('a')${keep});`,
      `DELETE FROM integrations WHERE id IN ('a')${keep};`,
    ]);
  });
});

describe('the consumer DELETEs detach and close private row threads (AECI-1542, §15.5)', () => {
  const NOW = '2026-10-30T00:00:00.000Z';

  it('closes the open thread with one audit row, keeps a closed one closed, and spares a held row', async () => {
    const t = await makeTestDb();
    try {
      const run = async (sql: string, ...args: unknown[]) => await t.run(sql, ...args);
      for (const id of ['p1', 'p2']) {
        await run(
          `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
          id,
          id,
          id,
          NOW,
          NOW,
        );
      }
      for (const id of ['va', 'vb']) {
        await run(
          `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
          id,
          id,
          id,
          NOW,
          NOW,
        );
      }
      await run(
        `INSERT INTO taxonomy_data_objects (id, slug, name, display_order, created_at, updated_at)
           VALUES ('do1','rfis','RFIs',10,?,?)`,
        NOW,
        NOW,
      );
      for (const [id, claimedAt] of [
        ['gone', null],
        ['held', NOW],
      ] as const) {
        await run(
          `INSERT INTO integrations (id, source_product_id, target_product_id, claimed_at, created_at, updated_at)
             VALUES (?, 'p1', 'p2', ?, ?, ?)`,
          id,
          claimedAt,
          NOW,
          NOW,
        );
      }
      const claim = async (id: string, integrationId: string, direction: string) =>
        await run(
          `INSERT INTO claims (id, integration_id, data_object_id, direction, created_at, updated_at)
             VALUES (?, ?, 'do1', ?, ?, ?)`,
          id,
          integrationId,
          direction,
          NOW,
          NOW,
        );
      await claim('c-open', 'gone', 'a_to_b');
      await claim('c-closed', 'gone', 'b_to_a');
      await claim('c-held', 'held', 'a_to_b');
      const thread = async (id: string, claimId: string, closed: boolean) =>
        await run(
          `INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, closed_at, closed_reason, created_at)
             VALUES (?, ?, 'va', 'vb', ?, ?, ?)`,
          id,
          claimId,
          closed ? NOW : null,
          closed ? 'retired' : null,
          NOW,
        );
      await thread('t-open', 'c-open', false);
      await thread('t-closed', 'c-closed', true);
      await thread('t-held', 'c-held', false);

      const ddl = (await catalogDdl(t, 'integrations'))!;
      const statements = guardedAnchorDeleteSql({
        table: 'integrations',
        anchorColumn: 'integration_id',
        ph: `'gone', 'held'`,
        keep: notVendorHeldSql(ddl),
        threadDetach: { now: '2026-10-30T01:00:00.000Z', metadata: { source: 'ops-cli' } },
      });
      for (const statement of statements) await t.run(statement);

      // `anchor_snapshot` is `jsonb`, which reads back as text with its own spacing, so
      // it is compared parsed.
      const threads = (
        await t.all<Record<string, unknown>>(
          `SELECT id, claim_id, anchor_snapshot, closed_at, closed_reason FROM claim_threads ORDER BY id`,
        )
      ).map((r) => ({
        ...r,
        anchor_snapshot:
          typeof r.anchor_snapshot === 'string'
            ? JSON.stringify(JSON.parse(r.anchor_snapshot))
            : r.anchor_snapshot,
      }));
      expect(threads).toEqual([
        {
          id: 't-closed',
          claim_id: null,
          anchor_snapshot: JSON.stringify({ anchorId: 'gone', dataObjectId: 'do1' }),
          closed_at: NOW,
          closed_reason: 'retired',
        },
        // A vendor-held row survives, so its thread is untouched.
        {
          id: 't-held',
          claim_id: 'c-held',
          anchor_snapshot: null,
          closed_at: null,
          closed_reason: null,
        },
        {
          id: 't-open',
          claim_id: null,
          anchor_snapshot: JSON.stringify({ anchorId: 'gone', dataObjectId: 'do1' }),
          closed_at: '2026-10-30T01:00:00.000Z',
          closed_reason: 'claim_removed',
        },
      ]);
      const audits = (await t.all(
        `SELECT entity_type, entity_id, after_state, metadata FROM audit_log WHERE action = 'thread.closed'`,
      )) as Array<{ entity_id: string; after_state: string; metadata: string }>;
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ entity_type: 'claim_thread', entity_id: 't-open' });
      expect(JSON.parse(audits[0]!.after_state)).toEqual({
        closedAt: '2026-10-30T01:00:00.000Z',
        closedReason: 'claim_removed',
      });
      expect(JSON.parse(audits[0]!.metadata)).toEqual({
        source: 'ops-cli',
        claimId: 'c-open',
        closedReason: 'claim_removed',
      });
      // AECI-1548: one notice per company, for the open thread only.
      const notices = (await t.all(
        `SELECT entity_id, vendor_id, metadata, created_at FROM audit_log WHERE action = 'notification.sent' ORDER BY vendor_id`,
      )) as Array<{
        entity_id: string;
        vendor_id: string;
        metadata: string;
        created_at: string;
      }>;
      expect(notices.map((n) => [n.entity_id, n.vendor_id, n.created_at])).toEqual([
        ['t-open', 'va', '2026-10-30T01:00:00.000Z'],
        ['t-open', 'vb', '2026-10-30T01:00:00.000Z'],
      ]);
      expect(JSON.parse(notices[0]!.metadata)).toEqual({
        kind: 'thread_closed',
        notificationId: 'portal-thread-closed',
        vendorId: 'va',
        otherVendorId: 'vb',
        otherVendorName: 'vb',
        threadId: 't-open',
        claimId: 'c-open',
        closedReason: 'claim_removed',
        dataObject: { slug: 'rfis', name: 'RFIs' },
      });
      expect(
        ((await t.all(`SELECT id FROM claims ORDER BY id`)) as { id: string }[]).map((r) => r.id),
      ).toEqual(['c-held']);
    } finally {
      t.dispose();
    }
  });
});

describe('the strand audit never reports a vendor-held PAIR as source-gone (AECI-1088)', () => {
  const pairRow = (id: string, extra: Record<string, unknown>) => ({
    id,
    name: id,
    mechanism_name: 'Agave',
    product_a_id: 'p1',
    product_b_id: 'p2',
    connector_product_id: 'c',
    built_by_vendor_id: null,
    claim_count: 0,
    attestation_count: 0,
    ...extra,
  });
  const deps = { slugOf: (id: string) => id, promotedOf: () => true };

  it('buckets claimed and vendor-created pairs as vendorHeld', () => {
    const out = classifyRows({
      rows: [
        pairRow('seeded-orphan', { claimedAt: null, origin: 'aeci' }),
        pairRow('claimed', { claimedAt: '2026-09-23T00:00:00.000Z', origin: 'aeci' }),
        pairRow('vendor-created', { claimedAt: null, origin: 'vendor' }),
      ],
      entryFor: evidencedPairEntry,
      claimedIds: new Set<string>(),
      strandedProductIds: new Set<string>(),
      strandedVendorIds: new Set<string>(),
      endpointsOf: evidencedPairEndpoints,
      deps,
    });
    expect(out.sourceGone.map((e: { id: string }) => e.id)).toEqual(['seeded-orphan']);
    expect(out.vendorHeld.map((e: { id: string }) => e.id)).toEqual(['claimed', 'vendor-created']);
  });
});
