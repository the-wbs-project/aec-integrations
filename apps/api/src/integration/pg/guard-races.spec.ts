/**
 * AECI-2634: every batch guard family, raced on two real connections (ADR 0065 §2.3
 * item 2, §7.1 item 5).
 *
 * The guards in the API (every `abortIf`, `abortIfNoChange`, `abortIfChangeCountIsNot`,
 * `abortCase`, `abortExpr` and `abortExprText` call site) fall into four families by what
 * the guard reads. What the race needs from Postgres differs by family:
 *
 * | Family | The guard reads | Raced here with |
 * |---|---|---|
 * | 1. Transition | the row count of the batch's own UPDATE or DELETE | contest and protest decisions (`contest-guards.spec.ts`); the thread retention sweep (exact count) |
 * | 2. State of another row | a row the batch does not write (EXISTS, NOT EXISTS, a value compare) | the licence-end mirror guard |
 * | 3. Cap | a count or existence over rows the batch then inserts | the My stack item cap; the AECI-2598 licence count-then-insert |
 * | 4. Raw SQL text | as 1 to 3, written as SQL text with `abortExprText` (ops scripts) | a guarded writing CTE |
 *
 * Families 2 and 3 are write skew: neither batch writes what the other reads first. Only
 * SERIALIZABLE (with `runBatch`'s retry) stops them, so each has a control run under READ
 * COMMITTED that shows the invariant breaking. The control proves the barrier forces the
 * race. Family 1 and the CTE hold under READ COMMITTED too, because the second writer
 * blocks on the first's row lock and re-checks its WHERE.
 *
 * Every batch here is built from the production builders, and runs through `runBatch` on
 * the production client.
 */

import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { STACK_MAX_ITEMS } from '@aeci/shared';

import {
  abortExprText,
  abortIfNoChange,
  isAbortError,
  runBatch,
  type BatchTuple,
} from '../../db/batch';
import { getDb, type Db } from '../../db/client';
import { licenses, stackItems } from '../../db/schema';
import type { Env } from '../../env';
import type { AuditLogEntry } from '@aeci/shared/audit-log';

import { auditInsert } from '../../lib/audit';
import { runThreadRetentionSweep } from '../../lib/claim-thread-lifecycle';
import {
  licenseEndMirrorGuard,
  loadVendorLicenses,
  noLiveLicenseSentinel,
  reconcileVerifiedMirror,
} from '../../lib/license';
import { stackLimitSentinel } from '../../lib/my-stack';
import {
  clearStatements,
  isBegin,
  isGuard,
  outcomes,
  race,
  resetDatabase,
  sqlQuery,
  type ControlIsolation,
  type RaceResult,
} from './harness';

const VENDOR = '00000000-0000-4000-8000-000000000001';
const VENDOR_B = '00000000-0000-4000-8000-000000000002';
const ACCOUNT = '00000000-0000-4000-8000-000000000050';
const PROFILE = '00000000-0000-4000-8000-000000000100';
const NOW = '2026-12-23T00:00:00.000Z';

const audit = (action: string, entityId: string): AuditLogEntry => ({
  actorId: null,
  actorType: 'system',
  action,
  entityType: 'license',
  entityId,
});

const count = async (text: string, values: unknown[] = []) =>
  (await sqlQuery<{ n: number }>(text, values))[0]!.n;

/** A guard abort, which is the loser's expected way out of a raced family-2 or -3 batch. */
function expectOneWinnerOneAbort(result: RaceResult<unknown, unknown>, token: string) {
  const { fulfilled, rejected } = outcomes(result.a, result.b);
  expect(fulfilled).toBe(1);
  expect(rejected).toHaveLength(1);
  expect(isAbortError(rejected[0], token)).toBe(true);
}

beforeEach(async () => {
  await resetDatabase();
  clearStatements();
  await sqlQuery(
    `INSERT INTO vendors (id, slug, company_name, verified, created_at, updated_at) VALUES
       ($1, 'autodesk', 'Autodesk', true, $3, $3), ($2, 'bentley', 'Bentley', false, $3, $3)`,
    [VENDOR, VENDOR_B, NOW],
  );
  await sqlQuery(
    `INSERT INTO billing_accounts (id, vendor_id, name, created_at, updated_at)
     VALUES ($1, $2, 'Autodesk billing', $3, $3)`,
    [ACCOUNT, VENDOR, NOW],
  );
});

// ─── Family 1: transition guards, an exact row count ─────────────────────────

describe('family 1, transition: the thread retention sweep (abortIfChangeCountIsNot)', () => {
  it('two sweeps on one page delete each thread once and audit the page once', async () => {
    await sqlQuery(
      `INSERT INTO claim_threads (id, vendor_a_id, vendor_b_id, created_at)
       SELECT 'thread-' || g, $1, $2, '2020-01-01T00:00:00.000Z' FROM generate_series(1, 5) g`,
      [VENDOR, VENDOR_B],
    );
    const sweep = (env: Env) => runThreadRetentionSweep(getDb(env).db, { now: new Date(NOW) });
    // Both sweeps read the same page before either batch begins.
    const result = await race(sweep, sweep, { pauseBefore: isBegin });
    expect(result.barrierMet).toBe(true);
    const values = [result.a, result.b].map((r) => {
      if (r.status !== 'fulfilled') throw r.reason;
      return r.value;
    });
    expect(values.map((v) => v.deleted).sort()).toEqual([0, 5]);
    expect(values.find((v) => v.deleted === 0)!.raced).toBe(true);
    expect(await count('SELECT count(*)::int AS n FROM claim_threads')).toBe(0);
    const rows = await sqlQuery<{ after_state: string }>(
      `SELECT after_state::text FROM audit_log WHERE action = 'thread.retention_deleted'`,
    );
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.after_state).count).toBe(5);
  });
});

// ─── Family 2: a guard on another row (write skew) ───────────────────────────

describe('family 2, state of another row: the licence-end mirror guard', () => {
  const L1 = '00000000-0000-4000-8000-000000000201';
  const L2 = '00000000-0000-4000-8000-000000000202';

  beforeEach(async () => {
    await sqlQuery(
      `INSERT INTO licenses (id, billing_account_id, source, starts_at, created_at, updated_at)
       VALUES ($1, $3, 'manual', $4, $4, $4), ($2, $3, 'manual', $4, $4, $4)`,
      [L1, L2, ACCOUNT, NOW],
    );
  });

  /**
   * An admin licence end, as `routes/admin-licenses.ts` composes it: read the vendor's
   * licences, then end one in a batch whose mirror guard says what the read predicted.
   * Each racer read the other licence as live, so each predicts no mirror flip.
   */
  const endLicense = (licenseId: string) => async (env: Env) => {
    const { db } = getDb(env);
    const vendorLicenses = await loadVendorLicenses(db, VENDOR);
    const stmts = [
      db
        .update(licenses)
        .set({ endedAt: NOW, endReason: 'admin', updatedAt: NOW })
        .where(sql`${licenses.id} = ${licenseId} AND ${licenses.endedAt} IS NULL`),
      abortIfNoChange(db, 'license-release-race', { inline: true }),
      licenseEndMirrorGuard(db, {
        vendorId: VENDOR,
        vendorLicenses,
        endingLicenseIds: new Set([licenseId]),
      }),
      reconcileVerifiedMirror(db, VENDOR, NOW),
      auditInsert(db, audit('license.ended', licenseId)),
    ];
    await runBatch(db, stmts as BatchTuple);
  };

  async function raceEnds(isolation?: ControlIsolation) {
    return race(endLicense(L1), endLicense(L2), {
      // Both mirror guards pass before either batch commits.
      pauseAfter: isGuard,
      isolation,
    });
  }

  it('under SERIALIZABLE one end commits and the other aborts on retry', async () => {
    const result = await raceEnds();
    expect(result.barrierMet).toBe(true);
    expectOneWinnerOneAbort(result, 'no-live-license');
    // The loser was sent round again by a serialization failure, then its guard fired.
    const loser = result.a.status === 'rejected' ? result.statsA : result.statsB;
    expect(loser.serializationFailures).toBeGreaterThanOrEqual(1);
    expect(loser.guardAborts).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM licenses WHERE ended_at IS NULL')).toBe(1);
    expect(
      await count(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'license.ended'`),
    ).toBe(1);
    const [vendor] = await sqlQuery<{ verified: boolean }>(
      'SELECT verified FROM vendors WHERE id = $1',
      [VENDOR],
    );
    expect(vendor!.verified).toBe(true);
  });

  it('control: under READ COMMITTED both commit, each having predicted no flip', async () => {
    const result = await raceEnds('READ COMMITTED');
    expect(result.barrierMet).toBe(true);
    expect(outcomes(result.a, result.b).fulfilled).toBe(2);
    // Both licences ended, so the mirror flipped, yet neither batch carried the guard
    // that predicts a flip. That is the purge the vendor page would have missed.
    expect(await count('SELECT count(*)::int AS n FROM licenses WHERE ended_at IS NULL')).toBe(0);
  });
});

// ─── Family 3: caps (count-then-insert) ──────────────────────────────────────

describe('family 3, cap: the AECI-2598 licence count-then-insert race', () => {
  /**
   * The spike's race on the real `licenses` table: "insert a licence only if the vendor
   * has no live one", with the production guard `noLiveLicenseSentinel` read first.
   */
  const grant = (licenseId: string) => async (env: Env) => {
    const { db } = getDb(env);
    await runBatch(db, [
      noLiveLicenseSentinel(db, VENDOR),
      db.insert(licenses).values({
        id: licenseId,
        billingAccountId: ACCOUNT,
        source: 'manual',
        startsAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      }),
      auditInsert(db, audit('license.granted', licenseId)),
    ]);
  };

  async function raceGrants(isolation?: ControlIsolation) {
    return race(grant('lic-a'), grant('lic-b'), { pauseAfter: isGuard, isolation });
  }

  it('under SERIALIZABLE with retry: one live licence, one audit row', async () => {
    const result = await raceGrants();
    expect(result.barrierMet).toBe(true);
    expectOneWinnerOneAbort(result, 'license-still-live');
    const loser = result.a.status === 'rejected' ? result.statsA : result.statsB;
    expect(loser.attempts).toBeGreaterThanOrEqual(2);
    expect(await count('SELECT count(*)::int AS n FROM licenses WHERE ended_at IS NULL')).toBe(1);
    expect(
      await count(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'license.granted'`),
    ).toBe(1);
  });

  it.each<ControlIsolation>(['READ COMMITTED', 'REPEATABLE READ'])(
    'control: under %s both commit and the vendor holds two live licences',
    async (isolation) => {
      const result = await raceGrants(isolation);
      expect(result.barrierMet).toBe(true);
      expect(outcomes(result.a, result.b).fulfilled).toBe(2);
      expect(await count('SELECT count(*)::int AS n FROM licenses WHERE ended_at IS NULL')).toBe(2);
    },
  );
});

describe('family 3, cap: the My stack item cap (stackLimitSentinel)', () => {
  beforeEach(async () => {
    await sqlQuery(
      `INSERT INTO profiles (id, role, created_at, updated_at) VALUES ($1, 'reviewer', $2, $2)`,
      [PROFILE, NOW],
    );
    // One short of the cap, and two spare products for the racers to add.
    await sqlQuery(
      `INSERT INTO products (id, slug, name, created_at, updated_at)
       SELECT 'prod-' || g, 'prod-' || g, 'Product ' || g, $1, $1 FROM generate_series(1, $2::int) g`,
      [NOW, STACK_MAX_ITEMS + 1],
    );
    await sqlQuery(
      `INSERT INTO stack_items (id, profile_id, product_id, added_at)
       SELECT 'item-' || g, $1, 'prod-' || g, $2 FROM generate_series(1, $3::int) g`,
      [PROFILE, NOW, STACK_MAX_ITEMS - 1],
    );
  });

  /** An add, as the route composes it: insert, then the cap sentinel, then audit. */
  const add = (productId: string) => async (env: Env) => {
    const { db } = getDb(env);
    await runBatch(db, [
      db.insert(stackItems).values({
        id: `item-${productId}`,
        profileId: PROFILE,
        productId,
        addedAt: NOW,
      }),
      stackLimitSentinel(db, PROFILE, 'items'),
      auditInsert(db, { ...audit('stack.item_added', productId), entityType: 'stack_item' }),
    ]);
  };

  async function raceAdds(isolation?: ControlIsolation) {
    return race(add(`prod-${STACK_MAX_ITEMS}`), add(`prod-${STACK_MAX_ITEMS + 1}`), {
      pauseAfter: isGuard,
      isolation,
    });
  }

  it(`under SERIALIZABLE the list stops at ${STACK_MAX_ITEMS}`, async () => {
    const result = await raceAdds();
    expect(result.barrierMet).toBe(true);
    const { fulfilled, rejected } = outcomes(result.a, result.b);
    expect(fulfilled).toBe(1);
    expect(isAbortError(rejected[0])).toBe(true);
    expect(
      await count('SELECT count(*)::int AS n FROM stack_items WHERE profile_id = $1', [PROFILE]),
    ).toBe(STACK_MAX_ITEMS);
  });

  it(`control: under READ COMMITTED the list passes ${STACK_MAX_ITEMS}`, async () => {
    const result = await raceAdds('READ COMMITTED');
    expect(result.barrierMet).toBe(true);
    expect(outcomes(result.a, result.b).fulfilled).toBe(2);
    expect(
      await count('SELECT count(*)::int AS n FROM stack_items WHERE profile_id = $1', [PROFILE]),
    ).toBe(STACK_MAX_ITEMS + 1);
  });
});

// ─── Family 4: raw SQL text guards (ops scripts) ─────────────────────────────

describe('family 4, raw SQL text: a guarded writing CTE (abortExprText)', () => {
  const P = '00000000-0000-4000-8000-000000000010';
  const TOKEN = 'it-rename-precondition';

  beforeEach(async () => {
    await sqlQuery(
      `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ($1, 'revit', 'Revit', $2, $2)`,
      [P, NOW],
    );
  });

  /** A slug rename in the shape the ops scripts write: the UPDATE and its guard in one
   *  statement, so the script needs no transaction of its own. */
  const rename = (to: string) => async (env: Env) => {
    const db: Db = getDb(env).db;
    const text =
      `WITH guarded AS (UPDATE products SET slug = '${to}' WHERE id = '${P}' AND slug = 'revit' RETURNING 1) ` +
      `SELECT CASE WHEN (SELECT count(*) FROM guarded) <> 1 THEN ${abortExprText(TOKEN)} END AS guard`;
    await runBatch(db, [
      db.execute(sql.raw(text)),
      auditInsert(db, { ...audit('product.slug_renamed', P), entityType: 'product' }),
    ]);
  };

  it('two renames from one slug: one lands, the other aborts', async () => {
    const result = await race(rename('revit-a'), rename('revit-b'), { pauseBefore: isBegin });
    expect(result.barrierMet).toBe(true);
    expectOneWinnerOneAbort(result, TOKEN);
    const [row] = await sqlQuery<{ slug: string }>('SELECT slug FROM products WHERE id = $1', [P]);
    expect(['revit-a', 'revit-b']).toContain(row!.slug);
    expect(
      await count(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'product.slug_renamed'`),
    ).toBe(1);
  });
});

describe('the lane reaches Postgres through the production client', () => {
  it('a racer env is Hyperdrive-shaped and getDb connects through it', async () => {
    const result = await race(
      async (env) => {
        expect(env.HYPERDRIVE?.connectionString).toMatch(/^postgres(ql)?:\/\//);
        const rows = await getDb(env).db.execute(
          sql`SELECT current_setting('application_name') AS app`,
        );
        return (rows.rows[0] as { app: string }).app;
      },
      async (env) => {
        const rows = await getDb(env).db.execute(
          sql`SELECT current_setting('statement_timeout') AS t`,
        );
        return (rows.rows[0] as { t: string }).t;
      },
      {},
    );
    expect(result.a.status === 'fulfilled' && result.a.value).toMatch(/^aeci_it_a_/);
    // `pgClientFor` sends STATEMENT_TIMEOUT_MS (50 s) as a startup parameter.
    expect(result.b.status === 'fulfilled' && result.b.value).toBe('50s');
  });
});
