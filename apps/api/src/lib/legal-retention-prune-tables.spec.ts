/**
 * The tables the legal retention prune reaches (AECI-2611). The Privacy Policy's "Retention"
 * section, `docs/runbooks/legal.md` and `docs/ANALYTICS.md` §11 promise what this prune
 * deletes and what a litigation hold keeps. The Postgres move (ADR 0065 §2.4) rebuilds its
 * SQL through `db/dialect.ts`, so this spec pins the reach by the statements a run executes,
 * not by the source text:
 *
 *   - a run with one due row in every table deletes from exactly {@link LEGAL_PRUNABLE},
 *     inserts only its `retention.pruned` row into `audit_log`, and updates nothing;
 *   - a global hold stops the run before any write;
 *   - a vendor hold keeps that vendor's rows, and the run still writes to no other table;
 *   - every count sentinel reads its count in a FROM subquery, the D1 expression-depth
 *     guard (AECI-1971): D1 caps an expression tree at a depth of 100.
 *
 * The behaviour of each arm is pinned in `legal-retention-prune.spec.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  agreementAcceptances,
  auditLog,
  billingAccounts,
  dmcaNotices,
  licenseGrants,
  litigationHolds,
  termsAcceptances,
  vendors,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  LEGAL_PRUNABLE,
  legalCutoffs,
  runLegalRetentionPrune,
  shiftYears,
} from './legal-retention-prune';

const NOW = new Date('2034-06-15T03:00:00.000Z');
const CUT = legalCutoffs(NOW);
const DAY = 86_400_000;
const shift = (at: string, days: number) => new Date(Date.parse(at) + days * DAY).toISOString();
const yearsAgo = (years: number, days = 0) =>
  shift(`${shiftYears('2034-06-15', -years)}T00:00:00.000Z`, -days);

/** The tables the prune deletes from, in report order. A change here is a legal change. */
const EXPECTED_TABLES = [
  'audit_log',
  'agreement_acceptances',
  'license_grants',
  'litigation_holds',
  'terms_acceptances',
  'workflow_instances',
  'workflow_transitions',
  'dmca_notices',
];

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

/** One row due in every table, each by the plainest rule that reaches it. */
async function seedOneDueRowPerTable() {
  // audit_log: an ordinary row a day past the four-year cutoff.
  await t.db.insert(auditLog).values({
    id: 'audit-old',
    actorType: 'system',
    action: 'product.updated',
    createdAt: shift(CUT.audit, -1),
  });
  // agreement_acceptances, arm C: no vendor, no claim, accepted six years and a day ago.
  await t.db.insert(agreementAcceptances).values({
    id: 'acc-old',
    document: 'vendor_terms',
    version: '1.0',
    source: 'claim',
    email: 'signer@example.test',
    vendorId: null,
    acceptedAt: shift(CUT.acceptance, -1),
  });
  // license_grants, arm D: the vendor row was deleted seven years ago.
  await t.db.insert(vendors).values({ id: 'v-host', slug: 'v-host', companyName: 'Host' });
  await t.db.insert(billingAccounts).values({ id: 'ba-v-host', vendorId: 'v-host', name: 'h' });
  await t.db.insert(licenseGrants).values({
    id: 'g-old',
    billingAccountId: 'ba-v-host',
    vendorId: 'v-gone',
    kind: 'grant',
    source: 'complimentary',
    quantity: 1,
    endsAt: '2026-01-01T00:00:00.000Z',
    termsVersion: '1.0',
    status: 'withdrawn',
    decidedAt: yearsAgo(6),
  });
  await t.db.insert(auditLog).values({
    id: 'vd-v-gone',
    actorType: 'system',
    action: 'vendor.deleted',
    entityType: 'vendor',
    entityId: 'v-gone',
    vendorId: 'v-gone',
    createdAt: yearsAgo(7),
  });
  // litigation_holds: a hold released a day before the four-year audit cutoff.
  await t.db.insert(litigationHolds).values({
    id: 'h-old',
    scope: 'vendor',
    vendorId: 'v-h-old',
    reason: 'A matter',
    placedBy: 'admin-1',
    placedAt: '2025-01-01T00:00:00.000Z',
    releasedAt: shift(CUT.audit, -1),
    releasedBy: 'admin-1',
    releaseReason: 'Matter closed',
  });
  // terms_acceptances: the account was deleted six years and a day ago.
  await t.db.insert(termsAcceptances).values({
    id: 't-old',
    document: 'terms',
    version: '1.0',
    profileId: 'p-old',
    email: 'reader@example.test',
    acceptedAt: yearsAgo(10),
    checkboxLabel: 'By signing in, you agree to our Terms of Service and Privacy Policy.',
    checkboxLabelSha256: 'a'.repeat(64),
    checkboxDefaultUnticked: false,
  });
  await t.db.insert(auditLog).values({
    id: 'ad-p-old',
    actorType: 'user',
    action: 'account.deleted',
    entityType: 'profile',
    entityId: 'p-old',
    createdAt: yearsAgo(6, 1),
  });
  // workflow_instances: an instance whose last action is past the audit cutoff.
  const old = shift(CUT.audit, -1);
  await t.db.insert(workflowInstances).values({
    id: 'wf-old',
    workflowType: 'review_moderation',
    entityId: 'e-wf-old',
    currentState: 'submitted',
    initiatedAt: shift(old, -30),
    completedAt: old,
  });
  await t.db.insert(workflowTransitions).values({
    id: 'tr-cascade',
    workflowId: 'wf-old',
    toState: 'next',
    createdAt: old,
  });
  // workflow_transitions: an old transition of an instance that is still live.
  await t.db.insert(workflowInstances).values({
    id: 'wf-live',
    workflowType: 'review_moderation',
    entityId: 'e-wf-live',
    currentState: 'submitted',
    initiatedAt: shift(old, -10),
  });
  for (const [id, createdAt] of [
    ['tr-old', shift(old, -10)],
    ['tr-young', shift(CUT.audit, 1)],
  ] as const) {
    await t.db.insert(workflowTransitions).values({
      id,
      workflowId: 'wf-live',
      toState: 'next',
      createdAt,
    });
  }
  // dmca_notices: a notice closed three years and a day ago.
  await t.db.insert(dmcaNotices).values({
    id: 'dn-old',
    kind: 'notice',
    receivedAt: yearsAgo(5),
    submitterName: 'Jane Doe',
    submitterContact: 'jane@example.test',
    action: 'removed',
    contentIdentified: 'https://example.test/x',
    closedAt: yearsAgo(3, 1),
    createdBy: 'admin-1',
    updatedBy: 'admin-1',
  });
}

interface Write {
  verb: 'delete' | 'insert' | 'update';
  table: string;
}

const WRITE_STATEMENT = /^\s*(delete from|insert into|update)\s+"(\w+)"/i;

/** Run the prune and return every statement it executed, and the writes among them. */
async function runAndRecord(): Promise<{ writes: Write[]; statements: string[] }> {
  const statements: string[] = [];
  const stop = t.onStatement((text) => statements.push(text));
  try {
    await runLegalRetentionPrune(t.db, NOW);
  } finally {
    stop();
  }
  const writes = statements.flatMap((text): Write[] => {
    const m = text.match(WRITE_STATEMENT);
    if (!m) return [];
    const verb = m[1]!.toLowerCase().split(' ')[0] as Write['verb'];
    return [{ verb, table: m[2]! }];
  });
  return { writes, statements };
}

/** The ids a read returned, sorted. */
const sorted = async (rows: Promise<{ id: string }[]>) => (await rows).map((r) => r.id).sort();

const tablesOf = (writes: Write[], verb: Write['verb']) =>
  [...new Set(writes.filter((w) => w.verb === verb).map((w) => w.table))].sort();

describe('the tables the legal retention prune reaches (AECI-2611)', () => {
  it('names the eight tables it may delete from', () => {
    expect([...LEGAL_PRUNABLE]).toEqual(EXPECTED_TABLES);
  });

  it('deletes from exactly those tables, inserts only its audit row, and updates nothing', async () => {
    await seedOneDueRowPerTable();

    const { writes } = await runAndRecord();

    expect(tablesOf(writes, 'delete')).toEqual([...EXPECTED_TABLES].sort());
    expect(tablesOf(writes, 'insert')).toEqual(['audit_log']);
    expect(writes.filter((w) => w.verb === 'insert')).toHaveLength(1);
    expect(tablesOf(writes, 'update')).toEqual([]);
    // And the rows went, not only the statements ran.
    expect(await sorted(t.db.select({ id: auditLog.id }).from(auditLog))).not.toContain(
      'audit-old',
    );
    expect(
      await sorted(t.db.select({ id: agreementAcceptances.id }).from(agreementAcceptances)),
    ).toEqual([]);
    expect(await sorted(t.db.select({ id: licenseGrants.id }).from(licenseGrants))).toEqual([]);
    expect(await sorted(t.db.select({ id: litigationHolds.id }).from(litigationHolds))).toEqual([]);
    expect(await sorted(t.db.select({ id: termsAcceptances.id }).from(termsAcceptances))).toEqual(
      [],
    );
    expect(await sorted(t.db.select({ id: workflowInstances.id }).from(workflowInstances))).toEqual(
      ['wf-live'],
    );
    expect(
      await sorted(t.db.select({ id: workflowTransitions.id }).from(workflowTransitions)),
    ).toEqual(['tr-young']);
    expect(await sorted(t.db.select({ id: dmcaNotices.id }).from(dmcaNotices))).toEqual([]);
  });

  it('writes nothing at all under a global hold', async () => {
    await seedOneDueRowPerTable();
    await t.db.insert(litigationHolds).values({
      scope: 'global',
      reason: 'Matter pending',
      placedBy: 'admin-1',
      placedAt: '2034-01-01T00:00:00.000Z',
    });

    const { writes } = await runAndRecord();

    expect(writes).toEqual([]);
  });

  it('under a vendor hold writes to no other table, and keeps the held vendor’s grant', async () => {
    await seedOneDueRowPerTable();
    await t.db.insert(litigationHolds).values({
      scope: 'vendor',
      vendorId: 'v-gone',
      reason: 'Matter pending',
      placedBy: 'admin-1',
      placedAt: '2034-01-01T00:00:00.000Z',
    });

    const { writes } = await runAndRecord();

    for (const table of tablesOf(writes, 'delete')) expect(EXPECTED_TABLES).toContain(table);
    expect(tablesOf(writes, 'insert')).toEqual(['audit_log']);
    expect(tablesOf(writes, 'update')).toEqual([]);
    expect(await sorted(t.db.select({ id: licenseGrants.id }).from(licenseGrants))).toEqual([
      'g-old',
    ]);
    expect(await sorted(t.db.select({ id: auditLog.id }).from(auditLog))).toContain('vd-v-gone');
  });

  it('reads every count sentinel in a FROM subquery, never inside a CASE (D1 depth cap)', async () => {
    await seedOneDueRowPerTable();

    const { statements } = await runAndRecord();

    const sentinels = statements.filter((s) => s.includes('(SELECT count(*) AS "n" FROM'));
    expect(sentinels.length).toBeGreaterThanOrEqual(EXPECTED_TABLES.length);
    for (const s of statements) expect(s).not.toMatch(/CASE WHEN \(SELECT count\(\*\)/i);
  });
});
