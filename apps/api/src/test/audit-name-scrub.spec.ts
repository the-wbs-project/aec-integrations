/**
 * AECI-2396: the one-time scrub in `scripts/ops/2026-12-audit-name-scrub/` clears the
 * names of accounts deleted before the erasure did it itself. It runs against deployed
 * databases only, so this spec runs its SQL on a database built from every migration.
 * It also pins the scrub's keys to `AUDIT_NAME_KEYS`, which the erasure uses.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ne } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { auditLog, profiles } from '../db/schema';
import { AUDIT_NAME_KEYS } from '../routes/account';
import { makeTestDb, type TestDb } from './d1';

const DIR = resolve(__dirname, '../../../../scripts/ops/2026-12-audit-name-scrub');
const read = (file: string) => readFileSync(resolve(DIR, file), 'utf8');

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const GONE = u(1);
const LIVE = u(2);

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

async function count(): Promise<number> {
  const sql = read('count.sql')
    .split('\n')
    .filter((line) => !line.startsWith('--'))
    .join('\n');
  return ((await t.get(sql)) as { rows_with_names: number }).rows_with_names;
}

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
  // A malformed value written by hand is skipped, never an error.
  await t.run(
    `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, before_state, metadata, created_at)
       VALUES (?, 'system', 'profile.updated', 'profile', ?, 'not json', 'not json', '2026-01-01T00:00:00.000Z')`,
    u(16),
    GONE,
  );
}

describe('scripts/ops/2026-12-audit-name-scrub', () => {
  it('uses the keys the erasure clears', () => {
    const apply = read('apply.sql');
    const countSql = read('count.sql');
    for (const path of Object.values(AUDIT_NAME_KEYS)) {
      expect(apply).toContain(`'${path}'`);
      expect(countSql).toContain(`'${path}'`);
    }
  });

  it("clears a deleted account's names, keeps every row, and leaves live accounts alone", async () => {
    await seed();
    const before = await t.db
      .select()
      .from(auditLog)
      .where(ne(auditLog.id, u(16)));
    expect(await count()).toBe(3);

    await t.exec(read('apply.sql'));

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

    expect(await t.get('SELECT before_state, metadata FROM audit_log WHERE id = ?', u(16))).toEqual(
      { before_state: 'not json', metadata: 'not json' },
    );
    const marker = rows.filter((r) => r.action === 'audit_log.names_scrubbed');
    expect(marker).toHaveLength(1);
    expect(marker[0]!.metadata).toMatchObject({ issue: 'AECI-2396', rows: 3 });
  });

  it('is safe to run twice: one marker row, nothing more changed', async () => {
    await seed();
    await t.exec(read('apply.sql'));
    const first = await t.db
      .select()
      .from(auditLog)
      .where(ne(auditLog.id, u(16)));
    await t.exec(read('apply.sql'));
    const second = await t.db
      .select()
      .from(auditLog)
      .where(ne(auditLog.id, u(16)));
    expect(second).toEqual(first);
    expect(await count()).toBe(0);
  });

  it('writes no marker row when there is nothing to clear', async () => {
    await t.exec(read('apply.sql'));
    expect(await t.get('SELECT count(*) AS n FROM audit_log')).toEqual({ n: 0 });
  });
});
