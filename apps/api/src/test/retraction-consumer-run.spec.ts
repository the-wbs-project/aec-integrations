/**
 * The retraction consumer on Postgres (AECI-2636, DRAFT for the AECI-2594 move).
 *
 * `scripts/ops/2026-09-retraction-consumer/consume.mjs` replaced `wrangler d1 execute`
 * with a `pg` connection through the strand audit's `pg-reader.mjs`. Two things are pinned:
 *
 *   1. The vendor-held read. Postgres folds an unquoted `AS claimedAt` to `claimedat`,
 *      which `isVendorHeld` does not read, so a claimed row would read as AECi's and be
 *      deleted. The consumer's own resolve SQL runs here on vendor-held rows, and the
 *      unquoted form is shown to lose them.
 *   2. A whole run. `main` takes its collaborators as one `io` object, so a dry run and an
 *      `--apply` run against this worker's test database, with a stubbed feed and a
 *      stubbed confirm. The run connects through its own `pg` client, as it does for real.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  integrationResolveSql,
  main,
  pairResolveSql,
  // @ts-expect-error — plain-ESM ops module, deliberately untyped.
} from '../../../../scripts/ops/2026-09-retraction-consumer/consume.mjs';
import {
  isVendorHeld,
  pgTableDdlSql,
  tableDdlOrThrow,
  vendorHeldColumnsSql,
  vendorHeldRefusals,
  // @ts-expect-error — plain-ESM ops module, deliberately untyped.
} from '../../../../scripts/ops/2026-09-retraction-consumer/vendor-held.mjs';
import {
  pgUrlEnvVar,
  vendorHeldSelectSql,
} from '../../../../scripts/ops/2026-09-stranded-row-audit/pg-reader.mjs';
import { makeTestDb, testDbUrl, type TestDb } from './d1';

const TS = '2026-12-01T00:00:00.000Z';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';
const UNANET = '00000000-0000-4000-8000-0000000000a1';
const VISTA = '00000000-0000-4000-8000-0000000000a2';
const SENTINEL = '00000000-0000-4000-8000-0000000000a3';
const EDGE = '00000000-0000-4000-8000-0000000000e1';
const HELD = '00000000-0000-4000-8000-0000000000e2';
const VENDOR_MADE = '00000000-0000-4000-8000-0000000000e3';
const PAIR_HELD = '00000000-0000-4000-8000-0000000000f1';
const TOOL = 'scripts/ops/2026-09-retraction-consumer/consume.mjs';

async function product(t: TestDb, id: string, slug: string): Promise<void> {
  await t.run(
    `INSERT INTO products (id, slug, name, integration_count, created_at, updated_at) VALUES (?, ?, ?, 7, ?, ?)`,
    id,
    slug,
    slug,
    TS,
    TS,
  );
}

async function integration(
  t: TestDb,
  id: string,
  source: string,
  target: string,
  held: { claimedAt?: string | null; origin?: string } = {},
): Promise<void> {
  await t.run(
    `INSERT INTO integrations (id, source_product_id, target_product_id, claimed_at, origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    source,
    target,
    held.claimedAt ?? null,
    held.origin ?? 'aeci',
    TS,
    TS,
  );
}

describe("the consumer's vendor-held read on Postgres", () => {
  it('classifies claimed and vendor-created rows as vendor-held, through the real resolve SQL', async () => {
    const t = await makeTestDb();
    for (const [id, slug] of [
      [A, 'a'],
      [B, 'b'],
      [C, 'c'],
    ] as const) {
      await product(t, id, slug);
    }
    await integration(t, EDGE, A, B);
    await integration(t, HELD, A, C, { claimedAt: TS });
    await integration(t, VENDOR_MADE, B, C, { origin: 'vendor' });
    await t.run(
      `INSERT INTO connector_evidenced_pairs (id, connector_product_id, product_a_id, product_b_id, claimed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      PAIR_HELD,
      C,
      A,
      B,
      TS,
      TS,
      TS,
    );

    // The DDL the consumer reads, through its own read.
    const ddl = async (table: string) => tableDdlOrThrow(await t.all(pgTableDdlSql(table)), table);
    const integrationsHeld = vendorHeldColumnsSql('i', await ddl('integrations'));
    const pairsHeld = vendorHeldColumnsSql('e', await ddl('connector_evidenced_pairs'));
    // One projection across both lanes: the consumer's and the strand audit's.
    expect(integrationsHeld).toBe(vendorHeldSelectSql('i'));
    expect(pairsHeld).toBe(vendorHeldSelectSql('e'));

    const ph = [EDGE, HELD, VENDOR_MADE].map((id) => `'${id}'`).join(',');
    const rows = await t.all<Record<string, unknown>>(
      `${integrationResolveSql(ph, { heldSql: integrationsHeld })} ORDER BY i.id`,
    );
    expect(Object.keys(rows[0]!)).toEqual(
      expect.arrayContaining(['aSlug', 'bSlug', 'claimedAt', 'vendorLinks']),
    );
    const items = rows.map((row) => ({
      entry: { supabaseId: row.id },
      table: 'integrations',
      row,
    }));
    expect(
      vendorHeldRefusals(items).map((i: { entry: { supabaseId: string } }) => i.entry.supabaseId),
    ).toEqual([HELD, VENDOR_MADE]);

    const pairs = await t.all<Record<string, unknown>>(
      pairResolveSql(`'${PAIR_HELD}'`, { heldSql: pairsHeld }),
    );
    expect(isVendorHeld(pairs[0])).toBe(true);

    // The bug this pins: the unquoted alias folds to `claimedat`, and the claimed row
    // (origin 'aeci') then reads as AECi's to delete.
    const unquoted = integrationsHeld.replace('AS "claimedAt"', 'AS claimedAt');
    expect(unquoted).not.toBe(integrationsHeld);
    const [folded] = await t.all<Record<string, unknown>>(
      integrationResolveSql(`'${HELD}'`, { heldSql: unquoted }),
    );
    expect(Object.keys(folded!)).toContain('claimedat');
    expect(isVendorHeld(folded)).toBe(false);
  });
});

describe('consume.mjs runs a retraction against the test database', () => {
  let outDir: string;
  let confirms: Array<{ entry_ids: string[] }>;

  beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), 'aeci-consume-spec-'));
    confirms = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(outDir, { recursive: true, force: true });
  });

  /** The sentinel edge, and the edge to retract with one claim and one attestation. */
  async function fixture(edgeHeld: { claimedAt?: string | null } = {}): Promise<TestDb> {
    const t = await makeTestDb();
    for (const [id, slug] of [
      [A, 'a'],
      [B, 'b'],
      [UNANET, 'unanet-crm-aec'],
      [VISTA, 'viewpoint-vista'],
    ] as const) {
      await product(t, id, slug);
    }
    await integration(t, SENTINEL, UNANET, VISTA);
    await integration(t, EDGE, A, B, edgeHeld);
    await t.run(
      `INSERT INTO taxonomy_data_objects (id, slug, name, display_order, created_at, updated_at)
         VALUES ('do1', 'rfis', 'RFIs', 10, ?, ?)`,
      TS,
      TS,
    );
    await t.run(
      `INSERT INTO claims (id, integration_id, data_object_id, direction, created_at, updated_at)
         VALUES ('claim-1', ?, 'do1', 'a_to_b', ?, ?)`,
      EDGE,
      TS,
      TS,
    );
    await t.run(
      `INSERT INTO attestations (id, claim_id, source, asserted, created_at, updated_at)
         VALUES ('att-1', 'claim-1', 'aeci', true, ?, ?)`,
      TS,
      TS,
    );
    return t;
  }

  const feed = [
    {
      id: 'entry-1',
      entity: 'integration',
      supabaseId: EDGE,
      rowId: 'rec1',
      name: 'A to B',
      // A semicolon inside a string literal must survive the write.
      reason: 'not a real integration; retracted upstream',
      deletedAt: TS,
      carrierProductIds: [],
    },
  ];

  function io() {
    const url = testDbUrl();
    return {
      env: {
        AECI_MCP_TOKEN: 'spec-token',
        [pgUrlEnvVar('local', 'readonly')]: url,
        [pgUrlEnvVar('local', 'app')]: url,
      },
      openMcpSession: async () => ({
        callWriteTool: async (name: string, args: { entry_ids: string[] }) => {
          expect(name).toBe('confirm_retractions');
          confirms.push(args);
          return { confirmed: args.entry_ids };
        },
      }),
      listAll: async () => ({ rows: feed, total: feed.length }),
      purgeTier: async () => {
        throw new Error('local has no edge cache: purgeTier must not be called');
      },
      outDir,
      guards: {
        HOLD: {},
        EXPECTED: { total: 1, inPairs: 0, inIntegrations: 1 },
        MAX_CASCADE: { claims: 1, attestations: 1 },
      },
    };
  }

  const count = async (t: TestDb, from: string) =>
    (await t.get<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`))!.n;

  it('a dry run reads, writes the preflight and rollback, and changes nothing', async () => {
    const t = await fixture();
    expect(await main(['--env', 'local'], io())).toBe(0);

    expect(await count(t, `integrations WHERE id = '${EDGE}'`)).toBe(1);
    expect(await count(t, `claims`)).toBe(1);
    expect(await count(t, `audit_log`)).toBe(0);
    expect(confirms).toEqual([]);
    const files = readdirSync(outDir).sort();
    expect(files.some((f) => f.startsWith('preflight-'))).toBe(true);
    const rollback = files.find((f) => f.startsWith('rollback-'));
    expect(rollback).toBeDefined();
    const sql = readFileSync(join(outDir, rollback!), 'utf8');
    expect(sql).toContain('INSERT INTO "integrations"');
    expect(sql).toContain('ON CONFLICT DO NOTHING;');
    expect(sql).not.toContain('INSERT OR IGNORE');
    expect(sql).not.toContain('"anchor_id"');
  });

  it('--apply deletes the row and its children, audits it, repairs counts and confirms', async () => {
    const t = await fixture();
    expect(await main(['--env', 'local', '--apply', '--confirm-count', '1'], io())).toBe(0);

    expect(await count(t, `integrations WHERE id = '${EDGE}'`)).toBe(0);
    expect(await count(t, `claims`)).toBe(0);
    expect(await count(t, `attestations`)).toBe(0);
    // The sentinel survives.
    expect(await count(t, `integrations WHERE id = '${SENTINEL}'`)).toBe(1);

    const audit = await t.all<{ entity_id: string; tool: string; reason: string }>(
      `SELECT entity_id, metadata->>'tool' AS tool,
              metadata->'retraction_journal'->>'reason' AS reason
         FROM audit_log WHERE action = 'integration.deleted'`,
    );
    expect(audit).toEqual([{ entity_id: EDGE, tool: TOOL, reason: feed[0]!.reason }]);

    const products = await t.all<{ id: string; integration_count: number; updated_at: string }>(
      `SELECT id, integration_count, updated_at FROM products WHERE id IN ('${A}', '${B}') ORDER BY id`,
    );
    expect(products).toHaveLength(2);
    for (const p of products) {
      expect(p.integration_count).toBe(0);
      expect(p.updated_at > TS).toBe(true);
    }
    expect(confirms).toEqual([{ entry_ids: ['entry-1'] }]);

    // The rollback the run wrote replays on Postgres: the row, its claim and the boolean
    // attestation come back. One INSERT per line.
    const rollback = readdirSync(outDir).find((f) => f.startsWith('rollback-'))!;
    const inserts = readFileSync(join(outDir, rollback), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('INSERT INTO '));
    expect(inserts).toHaveLength(3);
    for (const insert of inserts) await t.run(insert);
    expect(await count(t, `integrations WHERE id = '${EDGE}'`)).toBe(1);
    expect(await count(t, `attestations WHERE asserted = true`)).toBe(1);
  });

  it('refuses a vendor-held row end to end and writes nothing', async () => {
    const t = await fixture({ claimedAt: TS });
    expect(await main(['--env', 'local', '--apply', '--confirm-count', '1'], io())).toBe(1);
    expect(await count(t, `integrations WHERE id = '${EDGE}'`)).toBe(1);
    expect(await count(t, `claims`)).toBe(1);
    expect(await count(t, `audit_log`)).toBe(0);
    expect(confirms).toEqual([]);
  });

  it('refuses production without --allow-production, before any connection', async () => {
    const t = await fixture();
    const openDb = vi.fn();
    expect(await main(['--env', 'production'], { ...io(), openDb })).toBe(1);
    expect(openDb).not.toHaveBeenCalled();
    expect(await count(t, `integrations WHERE id = '${EDGE}'`)).toBe(1);
  });

  it('exits 2, naming the variable, when the connection string is unset', async () => {
    await fixture();
    const errors = vi.spyOn(console, 'error');
    expect(
      await main(['--env', 'local', '--apply', '--confirm-count', '1'], {
        ...io(),
        env: { AECI_MCP_TOKEN: 'spec-token' },
      }),
    ).toBe(2);
    expect(errors.mock.calls.flat().join('\n')).toContain(pgUrlEnvVar('local', 'app'));
  });
});
