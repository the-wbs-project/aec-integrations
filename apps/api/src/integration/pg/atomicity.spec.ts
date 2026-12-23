/**
 * AECI-2634: the audit invariant on real Postgres, through the production client.
 *
 * ADR 0022 and STAGE_1_SPEC §26: a domain write and its `audit_log` row commit together
 * or not at all. ADR 0065 §2.3: `runBatch` is one SERIALIZABLE transaction, retried whole
 * on 40001 and 40P01, and it holds the connection alone, so a statement from elsewhere on
 * the same client never lands inside it.
 */

import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { abortIf, isAbortError, MAX_BATCH_RETRIES, runBatch } from '../../db/batch';
import { getDb } from '../../db/client';
import { products, vendors } from '../../db/schema';
import type { Env } from '../../env';
import type { AuditLogEntry } from '@aeci/shared/audit-log';

import { auditInsert } from '../../lib/audit';
import {
  clearStatements,
  connectionName,
  envFor,
  hookConnection,
  isBegin,
  outcomes,
  race,
  resetDatabase,
  sqlQuery,
  statements,
  withDb,
} from './harness';

const VENDOR = '00000000-0000-4000-8000-000000000001';
const PRODUCT = '00000000-0000-4000-8000-000000000010';

function entry(action: string): AuditLogEntry {
  return {
    actorId: null,
    actorType: 'system',
    action,
    entityType: 'vendor',
    entityId: VENDOR,
  };
}

const auditActions = async () =>
  (await sqlQuery<{ action: string }>('SELECT action FROM audit_log ORDER BY created_at')).map(
    (r) => r.action,
  );
const vendorName = async () =>
  (
    await sqlQuery<{ company_name: string }>('SELECT company_name FROM vendors WHERE id = $1', [
      VENDOR,
    ])
  )[0]?.company_name;

/** The SQLSTATEs on an error's `cause` chain. Drizzle wraps the `pg` error. */
function codesOf(error: unknown): string[] {
  const out: string[] = [];
  for (let e = error as { code?: unknown; cause?: unknown } | undefined; e; ) {
    if (typeof e.code === 'string') out.push(e.code);
    e = e.cause as typeof e;
  }
  return out;
}

beforeEach(async () => {
  await resetDatabase();
  clearStatements();
  await withDb(async (db) => {
    await db.insert(vendors).values({ id: VENDOR, slug: 'autodesk', companyName: 'Autodesk' });
    await db.insert(products).values({ id: PRODUCT, slug: 'revit', name: 'Revit' });
  });
});

describe('a failed statement rolls back the mutation and its audit row together', () => {
  it('a foreign-key failure after the audit row rolls back both', async () => {
    const error = await withDb(async (db) =>
      runBatch(db, [
        db.update(vendors).set({ companyName: 'Changed' }).where(eq(vendors.id, VENDOR)),
        auditInsert(db, entry('vendor.updated')),
        db.execute(
          sql`INSERT INTO product_vendors (product_id, vendor_id, created_at) VALUES ('missing', ${VENDOR}, 'x')`,
        ),
      ]).catch((e: unknown) => e),
    );
    expect(codesOf(error)).toContain('23503');
    expect(await vendorName()).toBe('Autodesk');
    expect(await auditActions()).toEqual([]);
  });

  it('a failed audit insert rolls back the mutation before it', async () => {
    const error = await withDb(async (db) =>
      runBatch(db, [
        db.update(vendors).set({ companyName: 'Changed' }).where(eq(vendors.id, VENDOR)),
        // NOT NULL `action`: the audit row cannot land, so the write must not either.
        db.execute(
          sql`INSERT INTO audit_log (id, actor_type, created_at) VALUES ('a1', 'system', 'x')`,
        ),
      ]).catch((e: unknown) => e),
    );
    expect(codesOf(error)).toContain('23502');
    expect(await vendorName()).toBe('Autodesk');
    expect(await auditActions()).toEqual([]);
  });

  it('a guard abort rolls back the mutation and the audit row, and reads as an abort', async () => {
    const error = await withDb(async (db) =>
      runBatch(db, [
        db.update(vendors).set({ companyName: 'Changed' }).where(eq(vendors.id, VENDOR)),
        auditInsert(db, entry('vendor.updated')),
        abortIf(db, sql`true`, 'it-guard', { inline: true }),
      ]).catch((e: unknown) => e),
    );
    expect(codesOf(error)).toContain('AE001');
    expect(isAbortError(error, 'it-guard')).toBe(true);
    expect(await vendorName()).toBe('Autodesk');
    expect(await auditActions()).toEqual([]);
  });

  it('commits both when every statement succeeds, and the client works after a rollback', async () => {
    await withDb(async (db) => {
      await runBatch(db, [
        db.update(vendors).set({ companyName: 'Changed' }).where(eq(vendors.id, VENDOR)),
        abortIf(db, sql`true`, 'it-guard', { inline: true }),
      ]).catch(() => undefined);
      // Same invocation, same connection, after the rollback.
      await runBatch(db, [
        db.update(vendors).set({ companyName: 'Changed' }).where(eq(vendors.id, VENDOR)),
        auditInsert(db, entry('vendor.updated')),
      ]);
    });
    expect(await vendorName()).toBe('Changed');
    expect(await auditActions()).toEqual(['vendor.updated']);
  });
});

describe('a serialization retry re-runs the whole batch exactly once more', () => {
  /** Fail the first statement after the Nth BEGIN with `code`, as Postgres would. */
  function failAfterBegin(name: string, failOnAttempts: Set<number>, code: string) {
    let attempt = 0;
    let armed = false;
    return hookConnection(name, {
      before: (text) => {
        if (isBegin(text)) {
          attempt += 1;
          armed = failOnAttempts.has(attempt);
          return;
        }
        // Let the first write through, then fail the audit insert, so the attempt
        // has written something that must roll back.
        if (armed && /insert into "audit_log"/i.test(text)) {
          armed = false;
          throw Object.assign(new Error('could not serialize access (injected)'), { code });
        }
      },
    });
  }

  const bump = (db: Parameters<Parameters<typeof withDb>[0]>[0]) =>
    db
      .update(products)
      .set({ integrationCount: sql`${products.integrationCount} + 1` })
      .where(eq(products.id, PRODUCT));

  it.each(['40001', '40P01'])(
    'after a %s the write and its audit row land once, not twice',
    async (code) => {
      const name = connectionName('retry');
      const unhook = failAfterBegin(name, new Set([1]), code);
      try {
        await withDb(
          async (db) => runBatch(db, [bump(db), auditInsert(db, entry('product.bumped'))]),
          envFor(name),
        );
      } finally {
        unhook();
      }
      const [row] = await sqlQuery<{ integration_count: number }>(
        'SELECT integration_count FROM products WHERE id = $1',
        [PRODUCT],
      );
      expect(row!.integration_count).toBe(1);
      expect(await auditActions()).toEqual(['product.bumped']);
      expect(statements(name).filter((e) => isBegin(e.sql))).toHaveLength(2);
    },
  );

  it(`gives up after ${MAX_BATCH_RETRIES} retries and commits nothing`, async () => {
    const name = connectionName('exhaust');
    const unhook = failAfterBegin(name, new Set([1, 2, 3, 4, 5, 6]), '40001');
    let error: unknown;
    try {
      error = await withDb(
        async (db) =>
          runBatch(db, [bump(db), auditInsert(db, entry('product.bumped'))]).catch(
            (e: unknown) => e,
          ),
        envFor(name),
      );
    } finally {
      unhook();
    }
    expect(codesOf(error)).toContain('40001');
    expect(statements(name).filter((e) => isBegin(e.sql))).toHaveLength(MAX_BATCH_RETRIES + 1);
    const [row] = await sqlQuery<{ integration_count: number }>(
      'SELECT integration_count FROM products WHERE id = $1',
      [PRODUCT],
    );
    expect(row!.integration_count).toBe(0);
    expect(await auditActions()).toEqual([]);
  });
});

describe('a real deadlock on two connections', () => {
  const P2 = '00000000-0000-4000-8000-000000000011';

  it('is retried, and both batches land once each', async () => {
    await sqlQuery(
      `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ($1, 'p2', 'P2', 'x', 'x')`,
      [P2],
    );
    // A locks PRODUCT then wants P2. B locks P2 then wants PRODUCT.
    const bumpBoth = (first: string, second: string) => async (env: Env) => {
      const { db } = getDb(env);
      const bump = (id: string) =>
        db
          .update(products)
          .set({ integrationCount: sql`${products.integrationCount} + 1` })
          .where(eq(products.id, id));
      await runBatch(db, [bump(first), bump(second), auditInsert(db, entry('product.bumped'))]);
    };
    const result = await race(bumpBoth(PRODUCT, P2), bumpBoth(P2, PRODUCT), {
      pauseAfter: (text) => /^update "products"/i.test(text),
    });
    expect(result.barrierMet).toBe(true);
    expect(outcomes(result.a, result.b).fulfilled).toBe(2);
    const failures = result.statsA.serializationFailures + result.statsB.serializationFailures;
    expect(failures).toBeGreaterThanOrEqual(1);
    const rows = await sqlQuery<{ integration_count: number }>(
      'SELECT integration_count FROM products WHERE id IN ($1, $2)',
      [PRODUCT, P2],
    );
    expect(rows.map((r) => r.integration_count)).toEqual([2, 2]);
    expect(await auditActions()).toEqual(['product.bumped', 'product.bumped']);
  });
});

describe('a concurrent query on the same client does not land inside a batch', () => {
  it('a Promise.all sibling and a detached write wait for the batch, and survive its rollback', async () => {
    const name = connectionName('sibling');
    const MARKER = '00000000-0000-4000-8000-000000000099';
    let enteredBatch!: () => void;
    const inside = new Promise<void>((resolve) => {
      enteredBatch = resolve;
    });
    let releaseBatch!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    // Hold the transaction open right after its first write.
    const unhook = hookConnection(name, {
      after: async (text) => {
        if (/insert into "vendors"/i.test(text)) {
          enteredBatch();
          await released;
        }
      },
    });
    const settled: string[] = [];
    try {
      await withDb(async (db) => {
        const batch = runBatch(db, [
          db.insert(vendors).values({ id: MARKER, slug: 'marker', companyName: 'Marker' }),
          abortIf(db, sql`true`, 'it-sibling', { inline: true }),
        ]).then(
          () => settled.push('batch-committed'),
          () => settled.push('batch-rolled-back'),
        );
        await inside;
        // The batch's uncommitted row exists now. A sibling that ran inside the
        // transaction would see it, and a write there would roll back with it.
        const read = db
          .select({ id: vendors.id })
          .from(vendors)
          .where(eq(vendors.id, MARKER))
          .then((rows) => {
            settled.push('read');
            return rows;
          });
        const write = runBatch(db, [auditInsert(db, entry('sibling.write'))]).then(() =>
          settled.push('write'),
        );
        const raw = db.$client.query('SELECT pg_current_xact_id_if_assigned() AS xid').then((r) => {
          settled.push('raw');
          return r.rows[0] as { xid: string | null };
        });
        await new Promise((r) => setTimeout(r, 300));
        expect(settled).toEqual([]);
        releaseBatch();
        const [rows, , xid] = await Promise.all([read, write, raw, batch]);
        expect(rows).toEqual([]);
        // Outside any transaction: no transaction id is assigned.
        expect(xid.xid).toBeNull();
      }, envFor(name));
    } finally {
      unhook();
      releaseBatch();
    }
    expect(settled[0]).toBe('batch-rolled-back');
    expect(await auditActions()).toEqual(['sibling.write']);
    expect(await sqlQuery('SELECT id FROM vendors WHERE id = $1', [MARKER])).toEqual([]);
    // On the wire: the siblings ran after the batch's ROLLBACK.
    const wire = statements(name).map((e) => e.sql);
    const rollback = wire.findIndex((s) => /^ROLLBACK/i.test(s));
    const siblingRead = wire.findIndex((s) => /select "id" from "vendors"/i.test(s));
    expect(rollback).toBeGreaterThan(-1);
    expect(siblingRead).toBeGreaterThan(rollback);
  });
});
