/**
 * AECI-2396: the scrub (`scripts/audit-name-scrub.ts`, ported from the D1 SQL in
 * `scripts/ops/2026-12-audit-name-scrub/` by AECI-2636) clears the names of accounts
 * deleted before the erasure did it itself. It runs against deployed databases only, so
 * this spec runs it on the test database. It also pins the scrub's keys to
 * `AUDIT_NAME_KEYS`, which the erasure uses.
 */
import { ne } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { APPLY_STATEMENTS, COUNT_SQL, main, SCRUB_KEYS } from '../../scripts/audit-name-scrub';
import { auditLog, profiles } from '../db/schema';
import { AUDIT_NAME_KEYS } from '../routes/account';
import { makeTestDb, type TestDb } from './d1';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const GONE = u(1);
const LIVE = u(2);

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

async function count(): Promise<number> {
  return ((await t.get(COUNT_SQL)) as { rows_with_names: number }).rows_with_names;
}

/** One run of the script on the test database. Returns its exit code and output. */
async function scrub(...argv: string[]): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const code = await main(['--local', ...argv], {
    sdb: scriptDbOver(t.db.$client),
    log: (l) => out.push(l),
    error: (l) => out.push(l),
  });
  return { code, out };
}
const apply = () => scrub('--apply');

async function seed(): Promise<void> {
  await t.db.insert(profiles).values({ id: LIVE, displayName: 'Live Person' });
  await t.db.insert(auditLog).values([
    {
      id: u(10),
      actorType: 'user',
      action: 'profile.updated',
      entityType: 'profile',
      entityId: GONE,
      beforeState: { display_name: 'Ada', listing_view_preference: 'cards' },
      afterState: { display_name: 'Ada L' },
      metadata: { source: 'account' },
    },
    {
      id: u(11),
      actorType: 'admin',
      action: 'notification.sent',
      entityType: 'profile',
      entityId: GONE,
      metadata: { event: 'seat_revoked', seatUserId: GONE, seatName: 'Ada L' },
    },
    {
      id: u(12),
      actorType: 'admin',
      action: 'vendor_claim.granted',
      entityType: 'vendor_request',
      entityId: u(20),
      beforeState: { status: 'open', seat_display_name: null },
      afterState: { status: 'resolved', seat_display_name: 'Ada L' },
      metadata: { seat_user_id: GONE },
    },
    // A live account keeps its names.
    {
      id: u(13),
      actorType: 'user',
      action: 'profile.updated',
      entityType: 'profile',
      entityId: LIVE,
      afterState: { display_name: 'Live Person' },
    },
    {
      id: u(14),
      actorType: 'admin',
      action: 'vendor_claim.granted',
      entityType: 'vendor_request',
      entityId: u(21),
      afterState: { status: 'resolved', seat_display_name: 'Live Person' },
      metadata: { seat_user_id: LIVE },
    },
    // A deleted account's row with no name, and the deletion record itself.
    {
      id: u(15),
      actorType: 'user',
      action: 'account.deleted',
      entityType: 'profile',
      entityId: GONE,
      metadata: { source: 'account', initiated_by_self: true },
    },
  ]);
  // A value written by hand that is not an object is skipped, never an error. `jsonb`
  // refuses malformed JSON, so the D1 case 'not json' is a JSON string here. Its
  // after_state holds a name, so the row matches and the scalar must pass unchanged.
  await t.run(
    `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, before_state, after_state, metadata, created_at)
       VALUES (?, 'system', 'profile.updated', 'profile', ?, '"not json"', '{"display_name":"Ada"}', '"not json"', '2026-01-01T00:00:00.000Z')`,
    u(16),
    GONE,
  );
}

describe('scripts/audit-name-scrub.ts', () => {
  it('uses the keys the erasure clears', () => {
    expect(Object.fromEntries(Object.entries(SCRUB_KEYS).map(([k, v]) => [k, `$.${v}`]))).toEqual(
      AUDIT_NAME_KEYS,
    );
    const applySql = APPLY_STATEMENTS.join('\n');
    for (const key of Object.values(SCRUB_KEYS)) {
      expect(applySql).toContain(`'${key}'`);
      expect(COUNT_SQL).toContain(`'${key}'`);
    }
  });

  it('a dry run counts and writes nothing', async () => {
    await seed();
    const before = await t.db.select().from(auditLog);
    // u(16) holds a name too, in its after_state.
    const run = await scrub();
    expect(run.code).toBe(0);
    expect(run.out).toContain("Rows that hold a deleted account's name: 4");
    expect(run.out).toContain('Dry run. Nothing written. Re-run with --apply to write.');
    expect(await t.db.select().from(auditLog)).toEqual(before);
  });

  it("clears a deleted account's names, keeps every row, and leaves live accounts alone", async () => {
    await seed();
    const before = await t.db
      .select()
      .from(auditLog)
      .where(ne(auditLog.id, u(16)));
    expect(await count()).toBe(4);

    expect((await apply()).code).toBe(0);

    expect(await count()).toBe(0);
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(ne(auditLog.id, u(16)));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(rows).toHaveLength(before.length + 1);

    expect(byId.get(u(10))!.beforeState).toEqual({
      display_name: null,
      listing_view_preference: 'cards',
    });
    expect(byId.get(u(10))!.afterState).toEqual({ display_name: null });
    expect(byId.get(u(10))!.metadata).toEqual({ source: 'account', names_cleared: 'AECI-2396' });
    expect(byId.get(u(11))!.metadata).toEqual({
      event: 'seat_revoked',
      seatUserId: GONE,
      seatName: null,
      names_cleared: 'AECI-2396',
    });
    expect(byId.get(u(12))!.afterState).toEqual({ status: 'resolved', seat_display_name: null });
    expect(byId.get(u(12))!.beforeState).toEqual({ status: 'open', seat_display_name: null });

    for (const id of [u(13), u(14), u(15)]) {
      expect(byId.get(id)).toEqual(before.find((r) => r.id === id));
    }

    expect(
      await t.get(
        'SELECT before_state::text AS b, after_state::text AS a, metadata::text AS m FROM audit_log WHERE id = ?',
        u(16),
      ),
    ).toEqual({ b: '"not json"', a: '{"display_name": null}', m: '"not json"' });
    const marker = rows.filter((r) => r.action === 'audit_log.names_scrubbed');
    expect(marker).toHaveLength(1);
    expect(marker[0]!.metadata).toMatchObject({ issue: 'AECI-2396', rows: 4 });
  });

  it('is safe to run twice: one marker row, nothing more changed', async () => {
    await seed();
    expect((await apply()).code).toBe(0);
    const first = await t.db
      .select()
      .from(auditLog)
      .where(ne(auditLog.id, u(16)));
    expect((await apply()).code).toBe(0);
    const second = await t.db
      .select()
      .from(auditLog)
      .where(ne(auditLog.id, u(16)));
    expect(second).toEqual(first);
    expect(await count()).toBe(0);
  });

  it('writes no marker row when there is nothing to clear', async () => {
    expect((await apply()).code).toBe(0);
    expect(await t.get('SELECT count(*) AS n FROM audit_log')).toEqual({ n: 0 });
  });
});
