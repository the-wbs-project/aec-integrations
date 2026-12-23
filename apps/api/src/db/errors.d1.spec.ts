/**
 * The error classifier against a real local D1 binding (AECI-2651).
 *
 * `errors.spec.ts` proves `db/errors.ts` against better-sqlite3 and hand-written D1
 * message shapes. This spec proves it against the text a real D1 binding produces. It
 * starts wrangler's `getPlatformProxy` (Miniflare underneath) with an in-memory D1
 * database and no remote binding, applies every committed migration, and trips each
 * constraint through Drizzle and `runBatch`, the path production takes. If Cloudflare changes D1's error text, every
 * conflict check would quietly return false. This spec turns that into a red test.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, type PlatformProxy } from 'wrangler';

import { isPromoteJobDuplicate } from '../routes/promote';
import { migrationFiles, statementsForMigration } from '../test/d1';
import { runBatch } from './batch';
import type { Db } from './client';
import {
  constraintViolation,
  isForeignKeyViolation,
  isUniqueViolation,
  uniqueViolationColumns,
} from './errors';
import { profiles, promoteJobs, schema, slugRedirects, vendors } from './schema';

const NOW = '2026-12-23T00:00:00.000Z';

let proxy: PlatformProxy<{ DB: D1Database }> | undefined;
let configDir: string | undefined;
let db: Db;

/** Runs `write` and returns what it threw. Fails the test when it does not throw. */
async function caught(write: () => Promise<unknown>): Promise<unknown> {
  try {
    await write();
  } catch (err) {
    return err;
  }
  throw new Error('expected the write to fail');
}

function insertVendor(id: string, slug: string) {
  return db.insert(vendors).values({ id, slug, companyName: `Vendor ${slug}` });
}

beforeAll(async () => {
  // A config with one D1 binding and nothing else, so the platform proxy starts no
  // other binding and reads none of the real Worker's config. It lives in a temp dir.
  configDir = mkdtempSync(join(tmpdir(), 'aeci-errors-d1-'));
  const configPath = join(configDir, 'wrangler.jsonc');
  writeFileSync(
    configPath,
    JSON.stringify({
      name: 'aeci-errors-d1-spec',
      compatibility_date: '2026-11-01',
      d1_databases: [
        { binding: 'DB', database_name: 'aeci-errors-d1-spec', database_id: 'local-only' },
      ],
    }),
  );
  proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath,
    envFiles: [],
    // In memory, gone at dispose. No remote proxy session, so nothing leaves the machine.
    persist: false,
    remoteBindings: false,
  });
  const d1 = proxy.env.DB;
  for (const file of migrationFiles()) {
    const stmts = statementsForMigration(file).map((s) => d1.prepare(s));
    if (stmts.length) await d1.batch(stmts);
  }
  db = drizzle(d1, { schema }) as unknown as Db;
}, 30_000);

afterAll(async () => {
  await proxy?.dispose();
  if (configDir) rmSync(configDir, { recursive: true, force: true });
});

describe('db/errors.ts against a real D1 binding (AECI-2651)', () => {
  it('a replayed promote_jobs insert reads as a promote job duplicate', async () => {
    const row = { jobId: 'job-aeci-2651-replay', result: { ok: true }, createdAt: NOW };
    await runBatch(db, [db.insert(promoteJobs).values(row)]);

    // A replay batch the way promote builds one: the ledger insert first, then a write.
    const err = await caught(() =>
      runBatch(db, [db.insert(promoteJobs).values(row), insertVendor('v-replay', 'replay')]),
    );

    expect(isPromoteJobDuplicate(err)).toBe(true);
    expect(isUniqueViolation(err)).toBe(true);
    expect(isUniqueViolation(err, 'promote_jobs.job_id')).toBe(true);
    expect(isUniqueViolation(err, 'vendors.slug')).toBe(false);
    expect(isForeignKeyViolation(err)).toBe(false);
    // D1 rolled the whole batch back: one ledger row, and the vendor write is gone.
    expect(
      await db.select().from(promoteJobs).where(eq(promoteJobs.jobId, row.jobId)),
    ).toHaveLength(1);
    expect(await db.select().from(vendors).where(eq(vendors.id, 'v-replay'))).toHaveLength(0);
  });

  it('a duplicate slug on a unique index names its column', async () => {
    await runBatch(db, [insertVendor('v-unique-1', 'dup-slug')]);

    const err = await caught(() => runBatch(db, [insertVendor('v-unique-2', 'dup-slug')]));

    expect(isUniqueViolation(err, 'vendors.slug')).toBe(true);
    expect(uniqueViolationColumns(err)).toEqual(['vendors.slug']);
    expect(isPromoteJobDuplicate(err)).toBe(false);
  });

  it('a composite primary key names every column', async () => {
    const redirect = { entity: 'vendor', fromSlug: 'old', toSlug: 'new', createdAt: NOW };
    await runBatch(db, [db.insert(slugRedirects).values(redirect)]);

    const err = await caught(() => runBatch(db, [db.insert(slugRedirects).values(redirect)]));

    expect(uniqueViolationColumns(err)).toEqual([
      'slug_redirects.entity',
      'slug_redirects.from_slug',
    ]);
  });

  it('a missing parent reads as a foreign key failure', async () => {
    const err = await caught(() =>
      runBatch(db, [db.insert(profiles).values({ id: 'user-orphan', vendorId: 'no-such-vendor' })]),
    );

    expect(isForeignKeyViolation(err)).toBe(true);
    expect(isUniqueViolation(err)).toBe(false);
    expect(isPromoteJobDuplicate(err)).toBe(false);
  });

  it('a CHECK failure names its constraint', async () => {
    const err = await caught(() =>
      runBatch(db, [
        db.insert(vendors).values({
          id: 'v-check',
          slug: 'check-slug',
          companyName: 'Check',
          publicPrivate: 'neither',
        }),
      ]),
    );

    expect(constraintViolation(err)).toMatchObject({
      kind: 'check',
      constraint: 'vendors_public_private_check',
    });
    expect(isUniqueViolation(err)).toBe(false);
    expect(isForeignKeyViolation(err)).toBe(false);
  });

  it('a NOT NULL failure names its column', async () => {
    const err = await caught(() =>
      runBatch(db, [
        db.insert(vendors).values({
          id: 'v-null',
          slug: 'null-slug',
          companyName: null as unknown as string,
        }),
      ]),
    );

    expect(constraintViolation(err)).toMatchObject({
      kind: 'not_null',
      columns: ['vendors.company_name'],
    });
  });
});
