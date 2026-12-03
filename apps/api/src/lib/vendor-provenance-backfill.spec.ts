/**
 * The AECI-1912 backfill (`scripts/ops/2026-12-vendor-provenance-backfill`), run for real
 * against the migrations. `scripts/ops/**` cannot import TypeScript, so this spec pins its
 * SQL to the audit shapes the live writers record, and its hash to the Worker's.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { auditLog, products, productVendors, vendorLogoUploads, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { authoredColumnsByHash, authoredValueHash } from './vendor-provenance';

interface TextColumn {
  column: string;
  key: string;
  created: boolean;
}
/** A plain .mjs ops script has no declaration file, so the shape is stated here. */
const script = (await import(
  join(process.cwd(), '../../scripts/ops/2026-12-vendor-provenance-backfill/plan.mjs')
)) as {
  TEXT_COLUMNS: TextColumn[];
  authoredTextSql: (entry: TextColumn) => string;
  hashUpdateSql: (column: string, row: { id: string; updated_at: string }, hash: string) => string;
  logoInsertSql: string;
  logoProjectionSql: string;
};

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const logo = (c: string) => `/api/logos/${c.repeat(64)}`;
const OLD = '2026-05-01T00:00:00.000Z';
const MID = '2026-06-01T00:00:00.000Z';
const NEW = '2026-07-01T00:00:00.000Z';
const VENDOR = u(90);
const OTHER = u(91);

let t: TestDb;
let audit = 100;

const row = (over: Partial<typeof auditLog.$inferInsert>) =>
  t.db.insert(auditLog).values({
    id: u(audit++),
    actorType: 'user',
    action: 'product.updated',
    entityType: 'product',
    entityId: u(1),
    createdAt: MID,
    ...over,
  });
const portal = { source: 'vendor-portal', vendorId: VENDOR };

/** What `run.mjs` does: list, hash in Node, write. */
const runText = () => {
  for (const entry of script.TEXT_COLUMNS) {
    const rows = t.raw.prepare(script.authoredTextSql(entry)).all() as {
      id: string;
      value: string;
      updated_at: string;
    }[];
    for (const r of rows) {
      const hash = createHash('sha256').update(r.value, 'utf8').digest('hex');
      t.raw.prepare(script.hashUpdateSql(entry.column, r, hash)).run();
    }
  }
};
const product = async (id = u(1)) =>
  (await t.db.select().from(products).where(eq(products.id, id)))[0]!;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR, slug: 'acme', companyName: 'Acme' },
    { id: OTHER, slug: 'other', companyName: 'Other' },
  ]);
  await t.db.insert(products).values([
    { id: u(1), slug: 'one', name: 'One', updatedAt: OLD },
    { id: u(2), slug: 'two', name: 'Two', updatedAt: OLD },
  ]);
  await t.db.insert(productVendors).values([
    { productId: u(1), vendorId: VENDOR },
    { productId: u(2), vendorId: VENDOR },
  ]);
});
afterEach(() => t.dispose());

describe('text hashes', () => {
  it('hashes a field the newest vendor save still matches, as the Worker reads it', async () => {
    await t.db
      .update(products)
      .set({ description: "Vendor's text", apiDocsUrl: 'https://docs.acme.test', updatedAt: OLD })
      .where(eq(products.id, u(1)));
    await row({ afterState: { description: "Vendor's text" }, metadata: portal });
    await row({ afterState: { apiDocsUrl: 'https://docs.acme.test' }, metadata: portal });
    runText();
    const p = await product();
    expect(p.vendorAuthoredHashes).toEqual({
      description: await authoredValueHash("Vendor's text"),
      api_docs_url: await authoredValueHash('https://docs.acme.test'),
    });
    expect(p.updatedAt).toBe(OLD);
    expect(await authoredColumnsByHash(p)).toEqual(new Set(['description', 'apiDocsUrl']));
  });

  it('skips a field changed since the vendor saved it, and an AECi save', async () => {
    await t.db
      .update(products)
      .set({ description: 'AECi text', summary: 'AECi summary', updatedAt: OLD })
      .where(eq(products.id, u(1)));
    await row({ afterState: { description: 'Vendor text' }, metadata: portal, createdAt: OLD });
    await row({
      afterState: { description: 'AECi text' },
      metadata: { source: 'admin' },
      createdAt: NEW,
    });
    await row({ afterState: { summary: 'AECi summary' }, metadata: { source: 'admin' } });
    runText();
    expect((await product()).vendorAuthoredHashes).toBeNull();
  });

  it('counts a vendor create only while no later write touched the field', async () => {
    await t.db
      .update(products)
      .set({ description: 'Made by vendor', summary: 'Promote rewrote this' })
      .where(eq(products.id, u(1)));
    await row({
      action: 'product.created',
      afterState: { fields: ['description', 'name', 'summary'] },
      metadata: { ...portal, reason: 'vendor-product-create' },
      createdAt: OLD,
    });
    await row({
      actorType: 'system',
      afterState: { summary: 'Promote rewrote this' },
      metadata: { source: 'promote' },
      createdAt: NEW,
    });
    runText();
    expect((await product()).vendorAuthoredHashes).toEqual({
      description: await authoredValueHash('Made by vendor'),
    });
  });

  it('keeps a live hash, and refuses a row saved after the read', async () => {
    await t.db
      .update(products)
      .set({
        description: 'Vendor text',
        vendorAuthoredHashes: { description: 'live' },
        updatedAt: OLD,
      })
      .where(eq(products.id, u(1)));
    await row({ afterState: { description: 'Vendor text' }, metadata: portal });
    runText();
    expect((await product()).vendorAuthoredHashes).toEqual({ description: 'live' });

    await t.db
      .update(products)
      .set({ summary: 'Read', updatedAt: OLD })
      .where(eq(products.id, u(2)));
    await row({ entityId: u(2), afterState: { summary: 'Read' }, metadata: portal });
    const [listed] = t.raw.prepare(script.authoredTextSql(script.TEXT_COLUMNS[1]!)).all() as {
      id: string;
      updated_at: string;
    }[];
    await t.db
      .update(products)
      .set({ summary: 'Saved meanwhile', updatedAt: NEW })
      .where(eq(products.id, u(2)));
    t.raw.prepare(script.hashUpdateSql('summary', listed!, 'stale')).run();
    expect((await product(u(2))).vendorAuthoredHashes).toBeNull();
  });
});

describe('logo inventory', () => {
  const inventory = async () =>
    (await t.db.select().from(vendorLogoUploads)).map((r) => `${r.vendorId}:${r.path}`).sort();

  it('lists every stored logo a vendor saved, set or replaced, once', async () => {
    await row({
      entityType: 'vendor',
      entityId: VENDOR,
      action: 'vendor.updated',
      afterState: { logoUrl: logo('a') },
      metadata: portal,
    });
    await row({ afterState: { logoUrl: logo('b') }, metadata: portal });
    await row({ afterState: { logoUrl: logo('b') }, metadata: portal });
    // An AECi write replaced a vendor logo: the before-state is the vendor's.
    await row({
      entityId: u(2),
      beforeState: { logoUrl: logo('c'), logoSource: 'vendor' },
      afterState: { logoUrl: logo('d'), logoSource: 'admin' },
      metadata: { source: 'admin' },
    });
    // Set on a vendor-created product, which leaves no logo in its audit row.
    await t.db
      .update(products)
      .set({ logoUrl: logo('e'), logoSource: 'vendor' })
      .where(eq(products.id, u(1)));
    await t.db
      .update(vendors)
      .set({ logoUrl: logo('f'), logoSource: 'vendor' })
      .where(eq(vendors.id, OTHER));

    const [projected] = t.raw.prepare(script.logoProjectionSql).all() as { would_write: number }[];
    expect(projected!.would_write).toBe(5);
    t.raw.prepare(script.logoInsertSql).run();
    t.raw.prepare(script.logoInsertSql).run();
    expect(await inventory()).toEqual(
      [
        `${VENDOR}:${logo('a')}`,
        `${VENDOR}:${logo('b')}`,
        `${VENDOR}:${logo('c')}`,
        `${VENDOR}:${logo('e')}`,
        `${OTHER}:${logo('f')}`,
      ].sort(),
    );
  });

  it('leaves out AECi logos, linked logos and malformed paths', async () => {
    await row({ afterState: { logoUrl: logo('d') }, metadata: { source: 'admin' } });
    await row({ afterState: { logoUrl: 'https://cdn.acme.test/a.png' }, metadata: portal });
    await row({ afterState: { logoUrl: '/api/logos/abc' }, metadata: portal });
    await row({ afterState: { logoUrl: `${logo('a')}/../x` }, metadata: portal });
    await row({ afterState: { logoUrl: logo('A') }, metadata: portal });
    await row({ afterState: { logoUrl: logo('g') }, metadata: portal });
    await row({ afterState: { logoUrl: `/api/logoz/${'a'.repeat(64)}` }, metadata: portal });
    await t.db
      .update(products)
      .set({ logoUrl: logo('e'), logoSource: 'admin' })
      .where(eq(products.id, u(1)));
    t.raw.prepare(script.logoInsertSql).run();
    expect(await inventory()).toEqual([]);
  });
});
