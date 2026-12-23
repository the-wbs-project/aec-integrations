/**
 * AECI-2636: `ops:verify-acceptance-chain` reads Postgres, and every fingerprint the chain
 * recorded on D1 still verifies.
 *
 * The chain files written before the move hold fingerprints of rows read from D1, where
 * the one boolean in the fingerprint input (`checkbox_default_unticked`) was the integer
 * 1 or 0. Postgres returns `true` or `false`. These specs pin fingerprints computed the D1
 * way, as literals, and check them against rows written to the test Postgres and read back
 * through the script's own read (`readDbInputs`). If the boolean were hashed as `true`,
 * every pre-move acceptance with a ticked-box record would show as `CHANGED`.
 */
import { canonicalJson } from '@aeci/shared/api/review-app-ownership';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readDbInputs, resolveTarget } from '../../scripts/verify-acceptance-chain';
import { billingAccounts, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  ACCEPTANCE_CHAIN_SCHEMA,
  applyEntries,
  chainKey,
  diffRows,
  FINGERPRINT_VERSION,
  hashedColumns,
  pruneAuditIds,
  rowFingerprint,
  serializeChainFile,
  stateSha256,
  verifyAcceptanceChain,
  type ChainEntry,
  type ChainFile,
  type ChainTable,
  type PriorRow,
  type RawRow,
} from './acceptance-chain';
import { sha256Hex, sha256HexBytes } from './hash';

/** An acceptance row exactly as `wrangler d1 execute --json` returned it on D1. */
const D1_ACCEPTANCE: RawRow = {
  id: 'acc-d1-ticked',
  document: 'vendor_terms',
  version: '1.0',
  source: 'claim',
  email: 'signer@example.com',
  profile_id: null,
  vendor_id: 'v-chain',
  billing_account_id: null,
  vendor_request_id: null,
  listing_request_id: null,
  stripe_checkout_session_id: null,
  accepted_at: '2026-11-01T10:00:00.000Z',
  ip: '203.0.113.7',
  user_agent: 'Mozilla/5.0',
  signer_name: 'Sam Signer',
  signer_title: 'CEO',
  company_legal_name: 'Acme Inc.',
  license_grant_id: null,
  grant_ends_at: null,
  method: 'portal_checkbox',
  text_sha256: 'a'.repeat(64),
  seat_role: 'owner',
  deal_reference: null,
  deal_signed_at: null,
  checkbox_label_sha256: 'b'.repeat(64),
  checkbox_default_unticked: 1,
  checkbox_label: 'I agree',
  listing_accuracy_version: '1.0',
  review_guidelines_version: '1.0',
  plans_page_version: null,
  plans_page_sha256: null,
  evidence_removed_at: null,
  created_at: '2026-11-01T10:00:00.000Z',
};

const D1_ACCEPTANCE_UNTICKED_FALSE: RawRow = {
  ...D1_ACCEPTANCE,
  id: 'acc-d1-zero',
  checkbox_default_unticked: 0,
};

const D1_ACCEPTANCE_NULL: RawRow = {
  ...D1_ACCEPTANCE,
  id: 'acc-d1-null',
  method: 'signed_deal',
  seat_role: null,
  checkbox_label_sha256: null,
  checkbox_default_unticked: null,
  checkbox_label: null,
};

/** A grant row as D1 returned it: `quantity` an integer, `items_json` its stored text. */
const D1_GRANT: RawRow = {
  id: 'grant-d1',
  billing_account_id: 'ba-chain',
  vendor_id: 'v-chain',
  kind: 'grant',
  source: 'complimentary',
  quantity: 3,
  starts_at: null,
  ends_at: '2027-11-01T00:00:00.000Z',
  reference: 'INV-7',
  notes: 'pilot',
  items_json: '[{"plan":"managed","quantity":3}]',
  terms_version: '1.0',
  status: 'accepted',
  granted_by: 'admin-1',
  acceptance_id: 'acc-d1-ticked',
  decided_at: '2026-11-01T10:00:00.000Z',
  decided_by: null,
  withdraw_reason: null,
  created_at: '2026-11-01T09:00:00.000Z',
  updated_at: '2026-11-01T10:00:00.000Z',
};

/**
 * The fingerprint recipe written out by hand, with no `normalize`: the hashed columns in
 * binary order, each value exactly as D1 returned it, through `canonicalJson`. This is
 * what the export computed for every pre-move row.
 */
function d1Fingerprint(table: ChainTable, row: RawRow): Promise<string> {
  const input: Record<string, unknown> = {};
  for (const column of hashedColumns(table)) input[column] = row[column] ?? null;
  return sha256Hex(canonicalJson(input));
}

/**
 * Pinned. A change here means a pre-move chain entry no longer verifies. The ticked row's
 * value was also checked outside this code: Python's `json.dumps(row, sort_keys=True,
 * separators=(',', ':'))` over the same D1 values, then SHA-256, gives the same hex.
 */
const PINNED = {
  'acc-d1-ticked': 'f7258b4413271026e5ff7040e2af35d931c48d1c66badf0006c2695b57337f53',
  'acc-d1-zero': '35ea599793be67a851974a3b7cf31d8ee87e232e39e879ecd1b2890063b98e80',
  'acc-d1-null': '0d96496fbfca20a5cc5d92d85fa57c22e7bee0513cdc21071d25eb7356b2ddb6',
  'grant-d1': 'ffd02441d79f11c7a8f47434f2fc2142057d676c6b535d8cf3829d09e5f406a1',
} as const;

/** The same rows written into Postgres, booleans as booleans. */
function pgShape(row: RawRow): RawRow {
  const v = row.checkbox_default_unticked;
  return 'checkbox_default_unticked' in row
    ? { ...row, checkbox_default_unticked: v === null ? null : v === 1 }
    : row;
}

async function insertRow(t: TestDb, table: ChainTable, row: RawRow): Promise<void> {
  const columns = Object.keys(row);
  await t.run(
    `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns
      .map((_, i) => `$${i + 1}`)
      .join(', ')})`,
    ...columns.map((c) => row[c]),
  );
}

describe('the pinned D1 fingerprints', () => {
  it('are what the hand-written D1 recipe gives', async () => {
    expect(await d1Fingerprint('agreement_acceptances', D1_ACCEPTANCE)).toBe(
      PINNED['acc-d1-ticked'],
    );
    expect(await d1Fingerprint('agreement_acceptances', D1_ACCEPTANCE_UNTICKED_FALSE)).toBe(
      PINNED['acc-d1-zero'],
    );
    expect(await d1Fingerprint('agreement_acceptances', D1_ACCEPTANCE_NULL)).toBe(
      PINNED['acc-d1-null'],
    );
    expect(await d1Fingerprint('license_grants', D1_GRANT)).toBe(PINNED['grant-d1']);
  });

  it('a boolean hashed as true or false would NOT match: the normalisation is load-bearing', async () => {
    const asBoolean: Record<string, unknown> = {};
    for (const c of hashedColumns('agreement_acceptances')) {
      asBoolean[c] = pgShape(D1_ACCEPTANCE)[c] ?? null;
    }
    expect(await sha256Hex(canonicalJson(asBoolean))).not.toBe(PINNED['acc-d1-ticked']);
  });
});

describe('verify-acceptance-chain on Postgres', () => {
  let t: TestDb;

  beforeEach(async () => {
    t = await makeTestDb();
    await t.db.insert(vendors).values({ id: 'v-chain', slug: 'chain-co', companyName: 'Chain Co' });
    await t.db
      .insert(billingAccounts)
      .values({ id: 'ba-chain', vendorId: 'v-chain', name: 'Chain Co' });
    for (const row of [D1_ACCEPTANCE, D1_ACCEPTANCE_UNTICKED_FALSE, D1_ACCEPTANCE_NULL]) {
      await insertRow(t, 'agreement_acceptances', pgShape(row));
    }
    await insertRow(t, 'license_grants', D1_GRANT);
  });
  afterEach(async () => {
    await t.dispose();
  });

  it('reads booleans back as true/false, and still fingerprints every row to its D1 value', async () => {
    const inputs = await readDbInputs(t.db.$client);
    const byId = new Map(inputs.rows.agreement_acceptances.map((r) => [r.id as string, r]));
    expect(byId.get('acc-d1-ticked')!.checkbox_default_unticked).toBe(true);
    expect(byId.get('acc-d1-zero')!.checkbox_default_unticked).toBe(false);
    expect(byId.get('acc-d1-null')!.checkbox_default_unticked).toBeNull();

    for (const row of inputs.rows.agreement_acceptances) {
      const id = row.id as keyof typeof PINNED;
      expect(await rowFingerprint('agreement_acceptances', row), id).toBe(PINNED[id]);
    }
    const [grant] = inputs.rows.license_grants;
    expect(grant!.quantity).toBe(3);
    expect(grant!.items_json).toBe(D1_GRANT.items_json);
    expect(await rowFingerprint('license_grants', grant!)).toBe(PINNED['grant-d1']);
  });

  it('a chain written on D1 verifies against the rows read from Postgres', async () => {
    // Seq 1 as the export wrote it before the move: entries carry the D1 fingerprints.
    const d1Rows = [
      ['agreement_acceptances', D1_ACCEPTANCE],
      ['agreement_acceptances', D1_ACCEPTANCE_UNTICKED_FALSE],
      ['agreement_acceptances', D1_ACCEPTANCE_NULL],
      ['license_grants', D1_GRANT],
    ] as const;
    const live = await Promise.all(
      d1Rows.map(async ([table, row]) => ({
        table,
        id: row.id as string,
        fingerprint: await d1Fingerprint(table, row),
        fields: {},
        createdAt: row.created_at as string,
      })),
    );
    const entries: ChainEntry[] = diffRows(live, []);
    const file: ChainFile = {
      schema: ACCEPTANCE_CHAIN_SCHEMA,
      seq: 1,
      day: '2026-11-20',
      created_at: '2026-11-20T18:00:00.000Z',
      prev_sha256: null,
      fingerprint_version: FINGERPRINT_VERSION,
      entries,
      state_sha256: await stateSha256(live),
    };
    applyEntries(new Map<string, PriorRow>(), entries);
    const bytes = serializeChainFile(file);
    expect(await sha256HexBytes(bytes)).toMatch(/^[0-9a-f]{64}$/);

    await t.run(
      `INSERT INTO "acceptance_chain_exports" ("seq", "day", "object_key", "sha256", "prev_sha256", "state_sha256", "entries", "tsa_status", "exported_at") VALUES (1, '2026-11-20', $1, $2, NULL, $3, $4, 'granted', '2026-11-20T18:00:00.000Z')`,
      chainKey(1),
      await sha256HexBytes(bytes),
      file.state_sha256,
      entries.length,
    );
    const inputs = await readDbInputs(t.db.$client);
    expect(inputs.ledgerMax).toBe(1);

    const result = await verifyAcceptanceChain({
      lockRules: null,
      files: [{ key: chainKey(1), bytes }],
      d1Rows: inputs.rows,
      pruneAuditIds: pruneAuditIds(inputs.prunes),
    });
    expect(result.findings.filter((f) => f.level === 'fail')).toEqual([]);
    expect(result).toMatchObject({ ok: true, chain: 'CHAIN INTACT', rows: 'ROWS MATCH' });
  });

  it('still reports CHANGED when a Postgres row differs from its D1 fingerprint', async () => {
    await t.run(
      `UPDATE "agreement_acceptances" SET "checkbox_default_unticked" = false WHERE "id" = 'acc-d1-ticked'`,
    );
    const inputs = await readDbInputs(t.db.$client);
    const row = inputs.rows.agreement_acceptances.find((r) => r.id === 'acc-d1-ticked')!;
    expect(await rowFingerprint('agreement_acceptances', row)).not.toBe(PINNED['acc-d1-ticked']);
  });

  it('reads the prune audit metadata from jsonb in either driver shape', async () => {
    await t.run(
      `INSERT INTO "audit_log" ("id", "actor_type", "action", "entity_type", "entity_id", "metadata", "created_at") VALUES ('al-1', 'system', 'retention.pruned', 'retention', 'run-1', $1::jsonb, '2026-11-21T00:00:00.000Z')`,
      JSON.stringify({ tables: [{ table: 'agreement_acceptances', ids: ['acc-gone'] }] }),
    );
    const inputs = await readDbInputs(t.db.$client);
    expect([...pruneAuditIds(inputs.prunes)]).toEqual(['agreement_acceptances:acc-gone']);
  });
});

describe('resolveTarget', () => {
  it('refuses production without --allow-production', () => {
    expect(() => resolveTarget(['--env', 'production'])).toThrow(/--allow-production/);
    expect(resolveTarget(['--env', 'production', '--allow-production']).tier).toBe('production');
    expect(resolveTarget(['--env', 'staging']).tier).toBe('staging');
    expect(resolveTarget(['--local']).tier).toBe('local');
  });
});
