import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import {
  attestations,
  auditLog,
  billingAccounts,
  claims,
  connectorCatalogs,
  connectorCatalogSurfaces,
  connectorEvidencedPairs,
  connectorPairs,
  connectorStubMappings,
  connectorStubs,
  integrations,
  licenses,
  pageViews,
  productDataObjects,
  productExtensions,
  products,
  productTrades,
  productVendors,
  productVersions,
  taxonomyDataObjects,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import { auditInsert, type BatchTuple } from '../lib/audit';
import { safeSlugify } from '../lib/data-object-vocabulary';
import { productListConfig } from '../lib/drizzle-helpers';
import { findProductCountDrift } from '../lib/recompute-counts';
import {
  endLicensesStatements,
  grantLicensesStatements,
  loadVendorLicenses,
  type LicenseBatch,
} from '../lib/license';
import { makeTestDb, type TestDb } from './d1';

describe('in-memory D1 harness (AECI-253)', () => {
  it('applies the migration: tables exist and start empty', async () => {
    const t = await makeTestDb();
    const rows = await t.db.query.products.findMany();
    expect(rows).toEqual([]);
    t.dispose();
  });

  it('hydrates a product via the relational query builder (vendor)', async () => {
    const t = await makeTestDb();
    await t.db.insert(vendors).values({ id: 'v1', slug: 'autodesk', companyName: 'Autodesk' });
    await t.db
      .insert(products)
      .values({ id: 'p1', slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
    await t.db.insert(productVendors).values({ productId: 'p1', vendorId: 'v1', isPrimary: true });

    const [row] = await t.db.query.products.findMany({
      ...productListConfig,
      where: eq(products.id, 'p1'),
    });
    expect(row?.name).toBe('Revit');
    expect(row?.productVendors[0]?.vendor.companyName).toBe('Autodesk');
    t.dispose();
  });

  it('batch() commits all statements atomically (audit-in-tx)', async () => {
    const t = await makeTestDb();
    await t.db.batch([
      t.db
        .insert(products)
        .values({ id: 'p2', slug: 'autocad', name: 'AutoCAD', promotionStatus: 'promoted' }),
      auditInsert(t.db, { actorType: 'system', action: 'product.created', entityId: 'p2' }),
    ]);
    expect((await t.db.select().from(products).where(eq(products.id, 'p2'))).length).toBe(1);
    expect((await t.db.select().from(auditLog)).length).toBe(1);
    t.dispose();
  });

  it('batch() runs relational queries with their mapper, findFirst as one row (AECI-1507)', async () => {
    const t = await makeTestDb();
    await t.db.insert(vendors).values({ id: 'v1', slug: 'autodesk', companyName: 'Autodesk' });
    await t.db
      .insert(products)
      .values({ id: 'p1', slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
    await t.db.insert(productVendors).values({ productId: 'p1', vendorId: 'v1', isPrimary: true });

    const [first, many, none] = await t.db.batch([
      t.db.query.products.findFirst({ ...productListConfig, where: eq(products.slug, 'revit') }),
      t.db.query.products.findMany({ ...productListConfig }),
      t.db.query.products.findMany({ where: eq(products.slug, 'nope'), limit: 1 }),
    ]);
    expect(first?.productVendors[0]?.vendor.companyName).toBe('Autodesk');
    expect(many.map((r) => r.id)).toEqual(['p1']);
    expect(none).toEqual([]);
    t.dispose();
  });

  it('batch() throws on an empty findFirst, as drizzle 0.45 does on D1 (AECI-1507)', async () => {
    const t = await makeTestDb();
    await expect(
      t.db.batch([t.db.query.products.findFirst({ where: eq(products.slug, 'nope') })]),
    ).rejects.toThrow(TypeError);
    t.dispose();
  });

  it('batch() rolls back the whole unit when a statement violates a constraint', async () => {
    const t = await makeTestDb();
    await expect(
      t.db.batch([
        t.db.insert(products).values({
          id: 'p3',
          slug: 'navisworks',
          name: 'Navisworks',
          promotionStatus: 'promoted',
        }),
        // Invalid actor_type → audit_log CHECK violation → the whole batch rolls back.
        auditInsert(t.db, {
          actorType: 'NOT_VALID' as unknown as 'system',
          action: 'product.created',
        }),
      ]),
    ).rejects.toThrow();

    // The state write must NOT have leaked — the §26.1 invariant.
    expect((await t.db.select().from(products).where(eq(products.id, 'p3'))).length).toBe(0);
    t.dispose();
  });

  it('batch() returns MAPPED rows for relational queries, positionally (AECI-1506)', async () => {
    // D1's native batch maps `db.query.*` results; the shim must match, or the pair
    // read would see raw rows (or crash on a builder with no `.all()` / `.run()`).
    const t = await makeTestDb();
    await t.db.insert(vendors).values({ id: 'v1', slug: 'autodesk', companyName: 'Autodesk' });
    await t.db
      .insert(products)
      .values({ id: 'p1', slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
    await t.db.insert(productVendors).values({ productId: 'p1', vendorId: 'v1', isPrimary: true });

    const [hit, miss, plain] = await t.db.batch([
      t.db.query.products.findMany({
        ...productListConfig,
        where: eq(products.slug, 'revit'),
        limit: 1,
      }),
      t.db.query.products.findMany({ where: eq(products.slug, 'nope'), limit: 1 }),
      t.db.select({ slug: products.slug }).from(products),
    ]);
    expect(hit[0]?.productVendors[0]?.vendor.companyName).toBe('Autodesk');
    expect(miss).toEqual([]);
    expect(plain).toEqual([{ slug: 'revit' }]);
    t.dispose();
  });
});

// Seed the two products + integration + data_object a claim needs. Returns the
// integration + data_object ids so a test can hang claims off them.
async function seedClaimPrereqs(t: Awaited<ReturnType<typeof makeTestDb>>) {
  await t.db.insert(products).values([
    { id: 'p1', slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
    { id: 'p2', slug: 'navisworks', name: 'Navisworks', promotionStatus: 'promoted' },
  ]);
  await t.db
    .insert(integrations)
    .values({ id: 'i1', sourceProductId: 'p1', targetProductId: 'p2' });
  await t.db
    .insert(taxonomyDataObjects)
    .values({ id: 'd1', slug: 'rfis', name: 'RFIs', displayOrder: 110, aliases: ['RFI'] });
  return { integrationId: 'i1', dataObjectId: 'd1' };
}

// The harness applies the REAL migration files, so this exercises the hand-authored
// `ALTER … ADD … CHECK` bodies in 0023 rather than a Drizzle-side approximation of them.
describe('maintenance marker columns (AECI-616)', () => {
  const seeds = [
    { table: 'vendors', row: { id: 'v1', slug: 'autodesk', companyName: 'Autodesk' } },
    { table: 'products', row: { id: 'p1', slug: 'revit', name: 'Revit' } },
  ] as const;

  it('defaults maintained_by to aeci and leaves last_reviewed_at NULL on insert', async () => {
    const t = await makeTestDb();
    await t.db.insert(vendors).values(seeds[0].row);
    await t.db.insert(products).values(seeds[1].row);
    await t.db.insert(products).values({ id: 'p2', slug: 'navisworks', name: 'Navisworks' });
    await t.db
      .insert(integrations)
      .values({ id: 'i1', sourceProductId: 'p1', targetProductId: 'p2' });

    // The unreviewed baseline: attribution with no date. NOTHING is backfilled from
    // `created_at` / `updated_at` / `promoted_at` — that is the point of the column.
    const rows = [
      (await t.db.select().from(vendors).where(eq(vendors.id, 'v1')))[0],
      (await t.db.select().from(products).where(eq(products.id, 'p1')))[0],
      (await t.db.select().from(integrations).where(eq(integrations.id, 'i1')))[0],
    ];
    for (const row of rows) {
      expect(row?.maintainedBy).toBe('aeci');
      expect(row?.lastReviewedAt).toBeNull();
    }
    t.dispose();
  });

  it('rejects an out-of-vocabulary maintained_by on all three tables', async () => {
    const t = await makeTestDb();
    await t.db.insert(products).values({ id: 'p2', slug: 'navisworks', name: 'Navisworks' });

    await expect(
      (async () => t.db.insert(vendors).values({ ...seeds[0].row, maintainedBy: 'partner' }))(),
    ).rejects.toThrow();
    await expect(
      (async () => t.db.insert(products).values({ ...seeds[1].row, maintainedBy: 'partner' }))(),
    ).rejects.toThrow();
    await t.db.insert(products).values(seeds[1].row);
    await expect(
      (async () =>
        t.db.insert(integrations).values({
          id: 'i1',
          sourceProductId: 'p1',
          targetProductId: 'p2',
          maintainedBy: 'partner',
        }))(),
    ).rejects.toThrow();
    t.dispose();
  });

  it('does not restamp last_reviewed_at on an unrelated write (no $onUpdate)', async () => {
    const t = await makeTestDb();
    const reviewed = '2026-03-04T00:00:00.000Z';
    // `updated_at` is pinned to a fixed past value rather than left at insert time:
    // `$onUpdate` stamps `Date.now()`, so an insert and update landing in the same
    // millisecond would produce identical strings and make the contrast below flaky.
    const staleUpdatedAt = '2020-01-01T00:00:00.000Z';
    await t.db
      .insert(products)
      .values({ ...seeds[1].row, lastReviewedAt: reviewed, updatedAt: staleUpdatedAt });

    // `updated_at` IS declared `$onUpdate`, so this write moves it. If
    // `last_reviewed_at` moved too, the marker would advertise a review that never
    // happened — which is the entire failure mode AECI-616 exists to prevent.
    await t.db.update(products).set({ name: 'Revit 2026' }).where(eq(products.id, 'p1'));
    const after = (await t.db.select().from(products).where(eq(products.id, 'p1')))[0];

    expect(after?.name).toBe('Revit 2026');
    expect(String(after?.updatedAt) > staleUpdatedAt).toBe(true);
    expect(after?.lastReviewedAt).toBe(reviewed);
    t.dispose();
  });
});

describe('claims / attestations spine (AECI-293)', () => {
  it('hydrates claim → dataObject + attestations, and defaults asserted=true', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    // `asserted` omitted → schema default true; only `aeci` is ever written in 1.5.
    await t.db.insert(attestations).values({ id: 'at1', claimId: 'c1', source: 'aeci' });

    const [row] = await t.db.query.claims.findMany({
      where: eq(claims.id, 'c1'),
      with: { dataObject: true, attestations: true, integration: true },
    });
    expect(row?.direction).toBe('a_to_b');
    expect(row?.dataObject.slug).toBe('rfis');
    expect(row?.dataObject.aliases).toEqual(['RFI']);
    expect(row?.integration?.id).toBe('i1');
    // AECI-721: the anchor is polymorphic, so the relation is nullable. This claim
    // is integration-anchored, so `anchor_id` mirrors `integration_id`.
    expect(row?.anchorId).toBe('i1');
    expect(row?.attestations).toHaveLength(1);
    expect(row?.attestations[0]?.source).toBe('aeci');
    expect(row?.attestations[0]?.asserted).toBe(true);
    t.dispose();
  });

  it('enforces the (integration_id, data_object_id, direction) claim identity', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    // Same identity, different id → the unique index rejects (the promote upsert target).
    await expect(
      (async () =>
        t.db
          .insert(claims)
          .values({ id: 'c2', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' }))(),
    ).rejects.toThrow();
    // A different direction on the same pair IS a distinct claim.
    await t.db
      .insert(claims)
      .values({ id: 'c3', integrationId: 'i1', dataObjectId: 'd1', direction: 'both' });
    expect((await t.db.select().from(claims)).length).toBe(2);
    t.dispose();
  });

  it('rejects out-of-vocabulary direction and attestation source (CHECK constraints)', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await expect(
      (async () =>
        t.db
          .insert(claims)
          .values({ id: 'cx', integrationId: 'i1', dataObjectId: 'd1', direction: 'sideways' }))(),
    ).rejects.toThrow();
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    await expect(
      (async () =>
        t.db.insert(attestations).values({ id: 'atx', claimId: 'c1', source: 'vendor_c' }))(),
    ).rejects.toThrow();
    t.dispose();
  });

  it('cascades claim→attestations and integration→claims; restricts data_object deletes', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    await t.db.insert(attestations).values({ id: 'at1', claimId: 'c1', source: 'aeci' });

    // A data_object with claims cannot be deleted (onDelete: restrict).
    await expect(
      (async () => t.db.delete(taxonomyDataObjects).where(eq(taxonomyDataObjects.id, 'd1')))(),
    ).rejects.toThrow();

    // Deleting the anchor integration cascades to its claims, and each claim
    // cascades to its attestations.
    await t.db.delete(integrations).where(eq(integrations.id, 'i1'));
    expect((await t.db.select().from(claims)).length).toBe(0);
    expect((await t.db.select().from(attestations)).length).toBe(0);
    t.dispose();
  });

  it('defaults claims.origin to aeci and rejects an out-of-vocabulary origin (AECI-603)', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    // Every claim in D1 today came from promote, so the default IS the backfill.
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    const [row] = await t.db.select().from(claims).where(eq(claims.id, 'c1'));
    expect(row?.origin).toBe('aeci');
    expect(row?.createdByVendorId).toBeNull();

    await expect(
      (async () =>
        t.db.insert(claims).values({
          id: 'cx',
          integrationId: 'i1',
          dataObjectId: 'd1',
          direction: 'both',
          origin: 'partner',
        }))(),
    ).rejects.toThrow();
    t.dispose();
  });

  it('allows one LIVE attestation per (claim, source) and permits retract-then-insert (AECI-603)', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    await t.db.insert(attestations).values({ id: 'at1', claimId: 'c1', source: 'vendor_a' });

    // Second live row in the same slot → the partial unique index rejects. This is what
    // makes two accounts on one vendor last-write-wins instead of stacking votes.
    await expect(
      (async () =>
        t.db.insert(attestations).values({ id: 'at2', claimId: 'c1', source: 'vendor_a' }))(),
    ).rejects.toThrow();
    // The OTHER slot on the same claim is unaffected.
    await t.db.insert(attestations).values({ id: 'at3', claimId: 'c1', source: 'vendor_b' });

    // Supersession is retract-then-insert, never UPDATE — history stays append-only for
    // the §9 timeline, and any number of retracted rows may share a slot.
    await t.db
      .update(attestations)
      .set({ retractedAt: '2026-08-14T00:00:00.000Z' })
      .where(eq(attestations.id, 'at1'));
    await t.db.insert(attestations).values({ id: 'at4', claimId: 'c1', source: 'vendor_a' });
    await t.db
      .update(attestations)
      .set({ retractedAt: '2026-08-15T00:00:00.000Z' })
      .where(eq(attestations.id, 'at4'));
    await t.db.insert(attestations).values({ id: 'at5', claimId: 'c1', source: 'vendor_a' });
    expect((await t.db.select().from(attestations)).length).toBe(4);
    t.dispose();
  });

  it('does NOT gate the slot index on the deprecated_at version stamp (AECI-603)', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    // `deprecated_at` says "this flow existed until v6" (STAGE_1_5_SPEC.md §3.3) — it is
    // a version stamp, not retirement. Stamping it must NOT free the slot, or AECI-303's
    // timeline would lose the row the moment a vendor recorded a deprecation.
    await t.db.insert(attestations).values({
      id: 'at1',
      claimId: 'c1',
      source: 'vendor_a',
      deprecatedAt: '2026-01-01T00:00:00.000Z',
    });
    await expect(
      (async () =>
        t.db.insert(attestations).values({ id: 'at2', claimId: 'c1', source: 'vendor_a' }))(),
    ).rejects.toThrow();
    t.dispose();
  });

  it('nulls the vendor provenance FKs on vendor delete rather than losing the row (AECI-603)', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db.insert(vendors).values({ id: 'v1', slug: 'acme', companyName: 'Acme' });
    await t.db.insert(claims).values({
      id: 'c1',
      integrationId: 'i1',
      dataObjectId: 'd1',
      direction: 'a_to_b',
      origin: 'vendor',
      createdByVendorId: 'v1',
    });
    await t.db.insert(attestations).values({
      id: 'at1',
      claimId: 'c1',
      source: 'vendor_a',
      attestedByVendorId: 'v1',
    });

    // ON DELETE SET NULL, not cascade: losing the vendor row must not delete the claim
    // or erase its historical assertion. AECi re-curates the orphan.
    await t.db.delete(vendors).where(eq(vendors.id, 'v1'));
    const [claim] = await t.db.select().from(claims).where(eq(claims.id, 'c1'));
    const [attestation] = await t.db.select().from(attestations).where(eq(attestations.id, 'at1'));
    expect(claim?.createdByVendorId).toBeNull();
    expect(claim?.origin).toBe('vendor');
    expect(attestation?.attestedByVendorId).toBeNull();
    t.dispose();
  });

  it('seed/data-objects.sql materialises exactly the 33-term vocabulary from the JSON mirror', async () => {
    const t = await makeTestDb();
    // Applying the real seed also proves it is valid against the migrated schema.
    const seedSql = readFileSync(join(process.cwd(), 'seed', 'data-objects.sql'), 'utf8');
    t.raw.exec(seedSql);

    const vocab = JSON.parse(
      readFileSync(join(process.cwd(), '..', '..', 'docs', 'data-object-vocabulary.json'), 'utf8'),
    ) as { terms: Array<{ slug: string }> };
    const expected = vocab.terms.map((term) => term.slug).sort();

    const seeded = (await t.db.select().from(taxonomyDataObjects)).map((row) => row.slug).sort();
    expect(seeded).toEqual(expected);
    expect(seeded).toHaveLength(33);
    t.dispose();
  });

  // The resolver keys every slug, name and alias through `safeSlugify` and the first
  // write wins (`loadDataObjectResolver`). A key shared by two terms therefore resolves
  // silently to whichever row loads first. Each vocabulary expansion must keep every key
  // pointing at one term (DATA_OBJECT_VOCABULARY.md §2.2).
  it('no slug, name or alias in the vocabulary resolves to two different terms', () => {
    const vocab = JSON.parse(
      readFileSync(join(process.cwd(), '..', '..', 'docs', 'data-object-vocabulary.json'), 'utf8'),
    ) as { terms: Array<{ slug: string; name: string; aliases: string[] }> };

    const owners = new Map<string, Set<string>>();
    for (const term of vocab.terms) {
      for (const value of [term.slug, term.name, ...term.aliases]) {
        const key = safeSlugify(value);
        expect(key, `"${value}" on ${term.slug} slugifies to nothing`).not.toBeNull();
        if (key === null) continue;
        const slugs = owners.get(key) ?? new Set<string>();
        slugs.add(term.slug);
        owners.set(key, slugs);
      }
    }

    const collisions = [...owners.entries()]
      .filter(([, slugs]) => slugs.size > 1)
      .map(([key, slugs]) => `${key}: ${[...slugs].join(', ')}`);
    expect(collisions).toEqual([]);
  });
});

/**
 * Constraint coverage for Stage 2 migration 2 (AECI-607 / §8.2). These run
 * against the REAL migration files, which is the point: `0022_slim_iron_lad.sql`
 * carries a **hand-authored** body because `drizzle-kit generate` emitted the two
 * `ALTER TABLE attestations ADD … REFERENCES product_versions(id)` statements
 * with no `ON DELETE` clause at all, silently dropping the SET NULL. The
 * "degrades the stamp" case below is the only thing that would catch a
 * regeneration quietly reverting that.
 */
describe('product versions (AECI-607)', () => {
  it('enforces label identity per product, but not across products', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db.insert(productVersions).values({
      id: 'pv1',
      productId: 'p1',
      label: '2026.1',
      sortKey: 20_260_000_100_000,
    });

    // Same label on the SAME product — rejected by product_versions_label_key.
    await expect(
      (async () =>
        t.db
          .insert(productVersions)
          .values({ id: 'pv2', productId: 'p1', label: '2026.1', sortKey: 1 }))(),
    ).rejects.toThrow();

    // Same label on a DIFFERENT product — fine. Two products may both ship a 2026.1.
    await t.db
      .insert(productVersions)
      .values({ id: 'pv3', productId: 'p2', label: '2026.1', sortKey: 20_260_000_100_000 });
    expect(await t.db.select().from(productVersions)).toHaveLength(2);
    t.dispose();
  });

  it('requires sort_key — ordering can never fall back to the label', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    // Raw SQL: the Drizzle types make the omission unrepresentable, and the
    // NOT NULL is what has to hold at the DB layer.
    expect(() =>
      t.raw
        .prepare(
          `INSERT INTO product_versions (id, product_id, label, created_at, updated_at)
           VALUES ('pv1', 'p1', '2026.1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow();
    t.dispose();
  });

  it('cascades product delete to its versions', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db
      .insert(productVersions)
      .values({ id: 'pv1', productId: 'p1', label: '2026.1', sortKey: 1 });

    await t.db.delete(products).where(eq(products.id, 'p1'));
    expect(await t.db.select().from(productVersions)).toEqual([]);
    t.dispose();
  });

  it('degrades an attestation version stamp to NULL on version delete, keeping the row', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db.insert(productVersions).values([
      { id: 'pv1', productId: 'p1', label: '2026.1', sortKey: 20_260_000_100_000 },
      { id: 'pv2', productId: 'p1', label: '2026.2', sortKey: 20_260_000_200_000 },
    ]);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    await t.db.insert(attestations).values({
      id: 'at1',
      claimId: 'c1',
      source: 'vendor_a',
      introducedAt: '2026-01-15',
      introducedVersionId: 'pv1',
      deprecatedVersionId: 'pv2',
    });

    // ON DELETE SET NULL — neither cascade nor restrict. Deleting a version must
    // not be rejected and must not erase the vendor's assertion: the attestation
    // survives and falls back to the coarse ISO date stamps (§8.2). Deleting a
    // version is not a back door to deleting an attestation.
    await t.db.delete(productVersions).where(eq(productVersions.id, 'pv1'));

    const [row] = await t.db.select().from(attestations).where(eq(attestations.id, 'at1'));
    expect(row?.introducedVersionId).toBeNull();
    expect(row?.introducedAt).toBe('2026-01-15');
    // The untouched stamp still points at its version.
    expect(row?.deprecatedVersionId).toBe('pv2');
    t.dispose();
  });

  it('hydrates both version stamps through their disambiguated relations', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    await t.db.insert(productVersions).values([
      { id: 'pv1', productId: 'p1', label: '2026.1', sortKey: 20_260_000_100_000 },
      { id: 'pv2', productId: 'p1', label: '2026.2', sortKey: 20_260_000_200_000 },
    ]);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    await t.db.insert(attestations).values({
      id: 'at1',
      claimId: 'c1',
      source: 'vendor_a',
      introducedVersionId: 'pv1',
      deprecatedVersionId: 'pv2',
    });

    // Two FKs into one table: without the `relationName` disambiguation these
    // two would collapse into the same relation.
    const [row] = await t.db.query.attestations.findMany({
      where: eq(attestations.id, 'at1'),
      with: { introducedVersion: true, deprecatedVersion: true },
    });
    expect(row?.introducedVersion?.label).toBe('2026.1');
    expect(row?.deprecatedVersion?.label).toBe('2026.2');
    t.dispose();
  });
});

// ---------------------------------------------------------------------------
// Trades facet (AECI-538 / AECI-540)
// ---------------------------------------------------------------------------

/** Apply a real reference-data seed file to the harness DB (multi-statement SQL). */
function applySeedFile(t: TestDb, file: string): void {
  const runSql = t.raw.exec.bind(t.raw);
  runSql(readFileSync(join(process.cwd(), 'seed', file), 'utf8'));
}

/**
 * RFC 9562 §5.5 UUIDv5 (SHA-1, name-based). The executable reference for the id
 * convention documented in the `seed/trades.sql` header: a term's id is
 * `uuidv5(slug, TRADE_NAMESPACE)`, and the namespace itself is
 * `uuidv5('https://aecintegrations.com/vocabulary/trade', URL_NS)` — the same
 * construction `seed/data-objects.sql` uses, one vocabulary path along.
 */
function uuidv5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const digest = createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
  const b = Buffer.from(digest.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50; // version 5
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const URL_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
const TRADE_NAMESPACE = uuidv5('https://aecintegrations.com/vocabulary/trade', URL_NAMESPACE);

interface TradeTerm {
  slug: string;
  name: string;
  description: string;
  display_order: number;
  aliases: string[];
}

describe('taxonomy_trades / product_trades (AECI-540)', () => {
  it('derives the namespace pinned in the seed header', () => {
    // Pinned literally so a bad refactor of `uuidv5()` cannot silently re-mint every id.
    expect(TRADE_NAMESPACE).toBe('af0d33bc-5814-524f-9c6c-cac49b84d5f0');
  });

  it('seed/trades.sql materialises the 34-term vocabulary verbatim from the JSON mirror', async () => {
    const t = await makeTestDb();
    // Applying the real seed also proves it is valid against the migrated schema.
    applySeedFile(t, 'trades.sql');

    const vocab = JSON.parse(
      readFileSync(join(process.cwd(), '..', '..', 'docs', 'trades-vocabulary.json'), 'utf8'),
    ) as { terms: TradeTerm[] };
    expect(vocab.terms).toHaveLength(34);

    const seeded = await t.db.select().from(taxonomyTrades);
    expect(seeded).toHaveLength(34);

    // Every field round-trips, not just the slug: `description` is part of the contract
    // (SEO landing copy) and `aliases` drives find-only promote resolution + Algolia
    // recall, so drift in either is a real defect rather than a cosmetic one.
    const bySlug = new Map(seeded.map((row) => [row.slug, row]));
    for (const term of vocab.terms) {
      const row = bySlug.get(term.slug);
      expect(row, `missing seeded trade: ${term.slug}`).toBeDefined();
      expect(row!.id).toBe(uuidv5(term.slug, TRADE_NAMESPACE));
      expect(row!.name).toBe(term.name);
      expect(row!.description).toBe(term.description);
      expect(row!.displayOrder).toBe(term.display_order);
      expect(row!.aliases).toEqual(term.aliases);
    }
    t.dispose();
  });

  it('re-applying the seed is idempotent (upsert on slug — never duplicates, never deletes)', async () => {
    const t = await makeTestDb();
    applySeedFile(t, 'trades.sql');
    const first = await t.db.select().from(taxonomyTrades);
    applySeedFile(t, 'trades.sql');
    const second = await t.db.select().from(taxonomyTrades);

    expect(second).toHaveLength(first.length);
    expect(second.map((r) => r.id).sort()).toEqual(first.map((r) => r.id).sort());
    t.dispose();
  });

  it('hydrates product → trade and cascades the taxonomy FK', async () => {
    const t = await makeTestDb();
    await t.db
      .insert(products)
      .values({ id: 'p1', slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
    await t.db.insert(taxonomyTrades).values({
      id: 't1',
      slug: 'electrical',
      name: 'Electrical',
      description: 'Power distribution, lighting, and electrical systems installation.',
      displayOrder: 80,
      aliases: ['Electric', 'Electrician'],
    });
    await t.db.insert(productTrades).values({ productId: 'p1', tradeId: 't1' });

    const [row] = await t.db.query.products.findMany({
      where: eq(products.id, 'p1'),
      with: { productTrades: { with: { trade: true } } },
    });
    expect(row?.productTrades[0]?.trade.slug).toBe('electrical');
    expect(row?.productTrades[0]?.trade.aliases).toEqual(['Electric', 'Electrician']);

    // Deleting a term cascades its join rows away — which is precisely why the seed
    // is upsert-only and never deletes (TRADES_VOCABULARY.md §3).
    await t.db.delete(taxonomyTrades).where(eq(taxonomyTrades.id, 't1'));
    expect((await t.db.select().from(productTrades)).length).toBe(0);
    t.dispose();
  });
});

// ---------------------------------------------------------------------------
// Product relations (AECI-2343, `STAGE_1_5_SPEC.md` §14.3 and §14.4). The harness
// applies the real migration files, so these assert the shipped DDL: the partial
// unique index, the `kind` default, and both foreign-key actions of the data list.
// ---------------------------------------------------------------------------
describe('product relations: product_extensions.kind and product_data_objects (AECI-2343)', () => {
  async function seedFamily(t: TestDb) {
    await t.db.insert(products).values([
      { id: 'plat', slug: 'procore', name: 'Procore' },
      { id: 'plat2', slug: 'autodesk-forma', name: 'Autodesk Forma' },
      { id: 'mod', slug: 'procore-quality-safety', name: 'Procore Quality & Safety' },
    ]);
    await t.db
      .insert(taxonomyDataObjects)
      .values({ id: 'd1', slug: 'inspections', name: 'Inspections', displayOrder: 10 });
  }

  it('defaults kind to extension, so pre-existing rows need no backfill', async () => {
    const t = await makeTestDb();
    await seedFamily(t);
    await t.db.insert(productExtensions).values({ productId: 'mod', hostProductId: 'plat' });
    const [row] = await t.db.select().from(productExtensions);
    expect(row?.kind).toBe('extension');
    t.dispose();
  });

  it('allows one module row per child and any number of extension rows', async () => {
    const t = await makeTestDb();
    await seedFamily(t);
    await t.db
      .insert(productExtensions)
      .values({ productId: 'mod', hostProductId: 'plat', kind: 'module' });
    // A second platform for the same module trips `product_extensions_module_key`.
    await expect(
      (async () =>
        t.db
          .insert(productExtensions)
          .values({ productId: 'mod', hostProductId: 'plat2', kind: 'module' }))(),
    ).rejects.toThrow();
    // An extension row beside the module row is fine (§14.3).
    await t.db
      .insert(productExtensions)
      .values({ productId: 'mod', hostProductId: 'plat2', kind: 'extension' });
    expect(await t.db.select().from(productExtensions)).toHaveLength(2);
    t.dispose();
  });

  it('carries no CHECK on kind: the enum lives in Zod, so a reserved kind needs no DDL', async () => {
    const t = await makeTestDb();
    const sqlText = (
      t.raw
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get('product_extensions') as { sql: string }
    ).sql;
    expect(sqlText).not.toMatch(/"?kind"?\s+IN\s*\(/i);
    t.dispose();
  });

  it('cascades the product side and restricts the vocabulary side of product_data_objects', async () => {
    const t = await makeTestDb();
    await seedFamily(t);
    await t.db.insert(productDataObjects).values({ productId: 'mod', dataObjectId: 'd1' });

    const [row] = await t.db.query.products.findMany({
      where: eq(products.id, 'mod'),
      with: { productDataObjects: { with: { dataObject: true } } },
    });
    expect(row?.productDataObjects[0]?.dataObject.slug).toBe('inspections');

    // The vocabulary is closed: deleting a term a list names fails loudly.
    await expect(
      (async () => t.db.delete(taxonomyDataObjects).where(eq(taxonomyDataObjects.id, 'd1')))(),
    ).rejects.toThrow();

    await t.db.delete(products).where(eq(products.id, 'mod'));
    expect(await t.db.select().from(productDataObjects)).toHaveLength(0);
    t.dispose();
  });

  it('pins every inbound foreign key of taxonomy_data_objects', async () => {
    // Both children RESTRICT, so a recreate of `taxonomy_data_objects` fails rather than
    // emptying them (`docs/migrations.md` §0). A CASCADE child here would make that
    // recreate a silent data loss.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name, f."from" AS col, f.on_delete AS onDelete
           FROM sqlite_master m, pragma_foreign_key_list(m.name) f
          WHERE m.type = 'table'
            AND m.name NOT LIKE 'sqlite_%'
            AND f."table" = 'taxonomy_data_objects'
          ORDER BY m.name, f."from"`,
      )
      .all();
    expect(inbound).toEqual([
      { name: 'claims', col: 'data_object_id', onDelete: 'RESTRICT' },
      { name: 'product_data_objects', col: 'data_object_id', onDelete: 'RESTRICT' },
    ]);
    t.dispose();
  });
});

// ---------------------------------------------------------------------------
// Connector lane (AECI-714) — the constraints that exist ONLY in SQL.
//
// Everything here is unreachable from a Zod schema or a TypeScript type: partial
// indexes, CHECK expressions, and the ON DELETE actions drizzle-kit is known to drop
// silently on ADD COLUMN (docs/migrations.md §0). The harness applies the real
// migration files, so these assert the shipped DDL rather than the schema literal.
// ---------------------------------------------------------------------------
describe('connector lane (AECI-714)', () => {
  /** A promoted product + a catalogue hanging off it, the minimum this lane needs. */
  async function seedCatalog(t: TestDb, opts: { catalogId?: string } = {}) {
    const catalogId = opts.catalogId ?? 'cat1';
    await t.db
      .insert(products)
      .values({ id: 'conn1', slug: 'mindcloud', name: 'MindCloud', productRole: 'connector' });
    await t.db.insert(connectorCatalogs).values({ id: catalogId, connectorProductId: 'conn1' });
    return catalogId;
  }

  const stubStamps = {
    firstSeenAt: '2026-08-27T06:10:37.867Z',
    lastSeenAt: '2026-08-27T06:11:54.977Z',
  };

  it('defaults managed_by to review — every catalogue starts review-authored (AECI-720)', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    const [row] = await t.db.select().from(connectorCatalogs);
    expect(row?.managedBy).toBe('review');
    t.dispose();
  });

  it('scopes stub identity to the catalogue — `adp` on two iPaaS are two listings', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    await t.db
      .insert(products)
      .values({ id: 'conn2', slug: 'zapier', name: 'Zapier', productRole: 'connector' });
    await t.db.insert(connectorCatalogs).values({ id: 'cat2', connectorProductId: 'conn2' });

    await t.db
      .insert(connectorStubs)
      .values({ id: 's1', catalogId: 'cat1', slug: 'adp', ...stubStamps });
    // Same slug, different catalogue — allowed, and the whole reason the unique index
    // is (catalog_id, slug) rather than slug alone.
    await t.db
      .insert(connectorStubs)
      .values({ id: 's2', catalogId: 'cat2', slug: 'adp', ...stubStamps });
    expect((await t.db.select().from(connectorStubs)).length).toBe(2);

    await expect(
      t.db
        .insert(connectorStubs)
        .values({ id: 's3', catalogId: 'cat1', slug: 'adp', ...stubStamps }),
    ).rejects.toThrow();
    t.dispose();
  });

  it('allows many mapped products per stub, but only ONE stub-level decision', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    await t.db
      .insert(connectorStubs)
      .values({ id: 's1', catalogId: 'cat1', slug: 'procore', ...stubStamps });
    await t.db.insert(products).values([
      { id: 'pm', slug: 'procore-pm', name: 'Procore Project Management' },
      { id: 'pf', slug: 'procore-financials', name: 'Procore Project Financials' },
    ]);

    // Many-to-many is the point of AECI-719: one listing, several of our SKUs.
    await t.db.insert(connectorStubMappings).values([
      {
        id: 'm1',
        stubId: 's1',
        catalogId: 'cat1',
        productId: 'pm',
        status: 'mapped',
        decidedBy: 'chris',
      },
      {
        id: 'm2',
        stubId: 's1',
        catalogId: 'cat1',
        productId: 'pf',
        status: 'mapped',
        decidedBy: 'chris',
      },
    ]);
    expect((await t.db.select().from(connectorStubMappings)).length).toBe(2);

    // SQLite treats NULLs as DISTINCT, so the (stub_id, product_id) unique index does
    // NOT make the decision a singleton — the partial index does.
    await t.db
      .insert(connectorStubs)
      .values({ id: 's2', catalogId: 'cat1', slug: 'acme', ...stubStamps });
    await t.db
      .insert(connectorStubMappings)
      .values({ id: 'm3', stubId: 's2', catalogId: 'cat1', status: 'no_record' });
    await expect(
      t.db
        .insert(connectorStubMappings)
        .values({ id: 'm4', stubId: 's2', catalogId: 'cat1', status: 'ambiguous_parked' }),
    ).rejects.toThrow();
    t.dispose();
  });

  it('lets a product be deleted even when two mapped rows point at it (the SET NULL trap)', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    await t.db
      .insert(connectorStubs)
      .values({ id: 's1', catalogId: 'cat1', slug: 'procore', ...stubStamps });
    await t.db.insert(products).values({ id: 'pm', slug: 'procore-pm', name: 'Procore PM' });
    await t.db
      .insert(connectorStubs)
      .values({ id: 's2', catalogId: 'cat1', slug: 'procore-2', ...stubStamps });
    await t.db.insert(connectorStubMappings).values([
      {
        id: 'm1',
        stubId: 's1',
        catalogId: 'cat1',
        productId: 'pm',
        status: 'mapped',
        decidedBy: 'chris',
      },
      {
        id: 'm2',
        stubId: 's2',
        catalogId: 'cat1',
        productId: 'pm',
        status: 'mapped',
        decidedBy: 'chris',
      },
    ]);

    // THIS is why the decision index is keyed on `status` and not on `product_id IS
    // NULL`: ON DELETE SET NULL nulls both rows at once, and a null-keyed partial
    // index would collide and make the product delete fail outright.
    await t.db.delete(products).where(eq(products.id, 'pm'));
    const rows = await t.db.select().from(connectorStubMappings);
    expect(rows.length).toBe(2);
    // The decision trail outlives the product — visible as an orphan, not tidied away.
    expect(rows.every((r) => r.productId === null && r.status === 'mapped')).toBe(true);
    t.dispose();
  });

  it('enforces the canonical pair ordering rather than trusting the caller', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    await t.db.insert(connectorStubs).values([
      { id: 'sa', catalogId: 'cat1', slug: 'acumatica', ...stubStamps },
      { id: 'sb', catalogId: 'cat1', slug: 'procore', ...stubStamps },
    ]);
    await t.db
      .insert(connectorPairs)
      .values({ id: 'pr1', catalogId: 'cat1', stubAId: 'sa', stubBId: 'sb', ...stubStamps });

    // The vendor publishes both directions as separate pages; without the CHECK the
    // reversed row inserts happily and the unique index never sees the collision.
    await expect(
      t.db
        .insert(connectorPairs)
        .values({ id: 'pr2', catalogId: 'cat1', stubAId: 'sb', stubBId: 'sa', ...stubStamps }),
    ).rejects.toThrow();
    expect((await t.db.select().from(connectorPairs))[0]?.surface).toBe('unknown');
    t.dispose();
  });

  it('cascades a catalogue delete through stubs, mappings and pairs', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    await t.db.insert(connectorCatalogSurfaces).values({
      id: 'sf1',
      catalogId: 'cat1',
      surfaceRole: 'apps',
      indexKind: 'sitemap',
      indexUrl: 'https://mindcloud.co/apps/sitemap.xml',
    });
    await t.db.insert(connectorStubs).values([
      { id: 'sa', catalogId: 'cat1', slug: 'acumatica', ...stubStamps },
      { id: 'sb', catalogId: 'cat1', slug: 'procore', ...stubStamps },
    ]);
    await t.db
      .insert(connectorPairs)
      .values({ id: 'pr1', catalogId: 'cat1', stubAId: 'sa', stubBId: 'sb', ...stubStamps });
    await t.db
      .insert(connectorStubMappings)
      .values({ id: 'm1', stubId: 'sa', catalogId: 'cat1', status: 'out_of_scope' });

    await t.db.delete(connectorCatalogs).where(eq(connectorCatalogs.id, 'cat1'));
    expect((await t.db.select().from(connectorCatalogSurfaces)).length).toBe(0);
    expect((await t.db.select().from(connectorStubs)).length).toBe(0);
    expect((await t.db.select().from(connectorPairs)).length).toBe(0);
    expect((await t.db.select().from(connectorStubMappings)).length).toBe(0);
    t.dispose();
  });

  it('pins the tables that cascade INTO connector_pairs — the next recreate depends on it', async () => {
    // A migration that recreates a table must know what hangs off it, because SQLite's
    // `DROP TABLE` fires foreign-key ACTIONS and `PRAGMA defer_foreign_keys` does not stop
    // them. `0032_mute_gateway.sql` was safe in drizzle-kit's generated order precisely
    // because this list was EMPTY. `0033_solid_nightcrawler.sql` (AECI-891) then gave
    // `claims` a `connector_pair_id`, so the next `connector_pairs` recreate is two levels
    // deep — connector_pairs → claims → attestations — and needs 0027's hand-assembled
    // ordering instead.
    //
    // This case lives here, at HEAD, on purpose. The equivalent assertion inside
    // `migration-0032.spec.ts` runs against the schema as 0032 left it and therefore
    // cannot ever see a child added later. A guard that structurally cannot fail is not a
    // guard. When this list grows, read the migration note in `0032_mute_gateway.sql`
    // before recreating the table.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'connector_pairs')
         ORDER BY m.name`,
      )
      .all()
      .map((r) => (r as { name: string }).name);
    expect(inbound).toEqual(['claims']);
    t.dispose();
  });

  it('holds every direction column to ONE vocabulary — the AECI-921 lockstep', async () => {
    // THREE tables carry a flow `direction`, and until AECI-921 one of them spoke
    // a different language: `integrations.direction` was `one-way | bidirectional`
    // and could not express a reverse flow at all, which is how a whole class of
    // edge came to render backwards on a live page (AECI-920).
    //
    // `connector_pairs` is deliberately NOT in this list and must not be added:
    // it is the REACHABLE tier and has no `direction` column at all, because a
    // pair that asserts no delivery has no flow to orient. Its `direction_role`
    // on `connector_stubs` is a different fact (which side of a catalogue surface
    // a stub sits on), not this one.
    //
    // Reading the CHECKs out of `sqlite_master` rather than asserting against the
    // Drizzle schema is deliberate: the schema is where a drift would be
    // introduced, so it cannot also be the oracle. This fails if any one of the
    // four is widened, narrowed or re-spelled on its own.
    const t = await makeTestDb();
    const ddl = (table: string) =>
      (
        t.raw
          .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name = ?`)
          .get(table) as { sql: string } | undefined
      )?.sql ?? '';

    const VOCABULARY = `"direction" IN ('a_to_b', 'b_to_a', 'both')`;
    for (const table of ['integrations', 'claims', 'connector_evidenced_pairs']) {
      expect(ddl(table), `${table} must use the shared direction vocabulary`).toContain(VOCABULARY);
    }
    // The reachable tier stays out of it — see above.
    expect(ddl('connector_pairs')).not.toContain('"direction"');

    // And nothing anywhere still admits the retired spellings.
    for (const table of ['integrations', 'claims', 'connector_evidenced_pairs']) {
      expect(ddl(table)).not.toContain("'one-way'");
      expect(ddl(table)).not.toContain("'bidirectional'");
    }
    t.dispose();
  });

  it('pins the tables that cascade INTO integrations — the next recreate depends on it', async () => {
    // The at-HEAD twin of the same assertion in `migration-0034.spec.ts`, and the
    // one that can still fail after a LATER migration adds a child. A migration
    // that recreates `integrations` must carry every table below out of the way
    // first, because SQLite's `DROP TABLE` fires foreign-key ACTIONS and
    // `PRAGMA defer_foreign_keys` does not stop them. 0027 measured 1,697 claims
    // and 1,697 attestations lost when that was got wrong on this exact table.
    //
    // `claims` and — since AECI-1008 — `integration_field_challenges`. The claims
    // chain is TWO deep (`attestations` hangs off `claims`), so a recreate needs a
    // carry table for each of the three, not one. The contest table is a leaf: its
    // own children are none, but its `ON DELETE CASCADE` means a recreate of
    // `integrations` in drizzle-kit's generated order would delete every contest.
    // `integration_vendor_links` (AECI-1007, 0045) is a second leaf of the same kind:
    // a recreate would delete every endpoint vendor's own listing and docs links.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'integrations')
         ORDER BY m.name`,
      )
      .all()
      .map((r) => (r as { name: string }).name);
    // AECI-2042 (0132): `sync_service_pair_contests` is a cascade leaf like the contest
    // table, and `sync_service_pair_vetoes` holds a SET NULL anchor. A recreate in
    // drizzle-kit's order would delete every report and detach every veto from its row
    // (the veto keeps its pair key, so it still blocks a re-create, but the row would
    // show again with `vetoed_at` intact only if that column survives the recreate).
    expect(inbound).toEqual([
      'claims',
      'integration_field_challenges',
      'integration_vendor_links',
      'sync_service_pair_contests',
      'sync_service_pair_vetoes',
    ]);
    t.dispose();
  });

  it('pins the tables that cascade INTO connector_evidenced_pairs — the next recreate depends on it', async () => {
    // `claims.connector_evidenced_pair_id` (AECI-721), whose chain is two deep through
    // `attestations`, and since AECI-1092 `integration_field_challenges.evidenced_pair_id`
    // (migration 0050), a leaf. A recreate of `connector_evidenced_pairs` in
    // drizzle-kit's generated order would empty all three, which is why AECI-1088 added
    // its ownership columns as plain ADDs (`docs/migrations.md` §3.3a).
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'connector_evidenced_pairs')
         ORDER BY m.name`,
      )
      .all()
      .map((r) => (r as { name: string }).name);
    // AECI-2042 (0132): the two Sync Service pair tables, as on `integrations` above.
    expect(inbound).toEqual([
      'claims',
      'integration_field_challenges',
      'sync_service_pair_contests',
      'sync_service_pair_vetoes',
    ]);
    t.dispose();
  });

  it('pins the tables that cascade INTO reviews — the next recreate depends on it', async () => {
    // `review_responses` (AECI-1175, migration 0058) is the FIRST cascade child of
    // `reviews`. A recreate of it in
    // drizzle-kit's generated order would now delete every vendor reply, so the next
    // one must carry `review_responses` out of the way first (`docs/migrations.md`
    // §3.3a, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.11). AECI-1613 (0108) added the
    // second, `review_updates`: the same recreate would delete every reviewer update.
    // AECI-1643's `0109` is that recreate: it carries both children through
    // `__carry_*` tables (`migration-0109.spec.ts`). The next recreate must carry a third.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'reviews')
         ORDER BY m.name`,
      )
      .all()
      .map((r) => (r as { name: string }).name);
    expect(inbound).toEqual(['review_responses', 'review_updates']);
    t.dispose();
  });

  it('keeps review_responses free of children — a rebuild of it stays a leaf rebuild', async () => {
    // A reply is one level deep (§11c.4). If a table ever references this one, a
    // status-CHECK change here stops being a cheap leaf rebuild.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'review_responses')`,
      )
      .all();
    expect(inbound).toEqual([]);
    t.dispose();
  });

  it('keeps review_updates free of children — a rebuild of it stays a leaf rebuild', async () => {
    // An update is one level deep (AECI-1613). If a table ever references this one, a
    // CHECK change here stops being a cheap leaf rebuild.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'review_updates')`,
      )
      .all();
    expect(inbound).toEqual([]);
    t.dispose();
  });

  it('keeps integration_field_challenges free of children — 0050 rebuilt it on that fact', async () => {
    // `0050_rainy_puma.sql` (AECI-1092) rebuilt this table in place, which is safe ONLY
    // because nothing holds a foreign key into it: dropping a table that is purely a
    // child fires no cascade anywhere. A table that later references it turns the next
    // rebuild into the dangerous class, so this list must be re-read, and the rebuild
    // re-planned, the day it stops being empty.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'integration_field_challenges')`,
      )
      .all();
    expect(inbound).toEqual([]);
    t.dispose();
  });

  it('keeps slug_redirects free of children — 0112 rebuilt it on that fact', async () => {
    // `0112_brown_sir_ram.sql` (AECI-979) recreated this table to widen its entity
    // CHECK, which is safe ONLY because nothing holds a foreign key into it. A table
    // that later references it turns the next CHECK change into the dangerous class.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name FROM sqlite_master m WHERE m.type = 'table'
           AND m.name NOT LIKE 'sqlite_%'
           AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f
                       WHERE f."table" = 'slug_redirects')`,
      )
      .all();
    expect(inbound).toEqual([]);
    t.dispose();
  });

  it('pins the tables that cascade INTO profiles — the next recreate depends on it', async () => {
    // `notification_preferences.profile_id` (AECI-1204, migration 0055) was the first
    // `ON DELETE CASCADE` child of `profiles`. A recreate of `profiles` in drizzle-kit's
    // generated order would fire that cascade and wipe every mute, and a wiped mute
    // silently starts emailing seats that opted out (`DATABASE_SCHEMA.md` §9.10). AECI-1296
    // (migration 0071) added `profile_details` and `profile_audiences`, the "About you"
    // answers (`DATABASE_SCHEMA.md` §7.1a). The same recreate would wipe those, and since
    // AECI-1534 (0100) every thread read marker in `claim_thread_reads`, and since AECI-2216
    // (0152) every reader's My stack list. SQLite's
    // `DROP TABLE` fires foreign-key ACTIONS and `PRAGMA defer_foreign_keys` does not stop
    // them (`docs/migrations.md` §0). When this list grows, plan the carry tables first.
    //
    // Only CASCADE is pinned here. The SET NULL children (reviewer and actor columns) are
    // a separate loss on the same recreate: they lose attribution, not rows.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name, f."from" AS col FROM sqlite_master m, pragma_foreign_key_list(m.name) f
          WHERE m.type = 'table'
            AND m.name NOT LIKE 'sqlite_%'
            AND f."table" = 'profiles'
            AND f.on_delete = 'CASCADE'
          ORDER BY m.name, f."from"`,
      )
      .all();
    expect(inbound).toEqual([
      { name: 'claim_thread_reads', col: 'profile_id' },
      { name: 'notification_preferences', col: 'profile_id' },
      { name: 'profile_audiences', col: 'profile_id' },
      { name: 'profile_details', col: 'profile_id' },
      // AECI-2216 (0152): My stack. A `profiles` recreate would wipe every reader's list.
      { name: 'stack_groups', col: 'profile_id' },
      { name: 'stack_items', col: 'profile_id' },
    ]);
    t.dispose();
  });

  // AECI-1534 (0100): private row threads (`STAGE_2_ATTESTATIONS_SPEC.md` §15.5).
  const inboundOf = (t: TestDb, parent: string) =>
    (
      t.raw
        .prepare(
          `SELECT m.name, f."from" AS col, f.on_delete AS onDelete
             FROM sqlite_master m, pragma_foreign_key_list(m.name) f
            WHERE m.type = 'table'
              AND m.name NOT LIKE 'sqlite_%'
              AND f."table" = ?
            ORDER BY m.name, f."from"`,
        )
        .all(parent) as { name: string; col: string; onDelete: string }[]
    ).map((r) => [r.name, r.col, r.onDelete]);

  it('pins every inbound foreign key of claims, SET NULL included — AECI-1534', async () => {
    // A recreate of `claims` fires both. The CASCADE empties `attestations` (0033
    // measured it). The SET NULL cuts every private thread from its row, so the thread
    // leaves the integration page and no later close can find it (§15.10). Carry both
    // through a `__carry_*` table (`docs/migrations.md` §3.3a).
    const t = await makeTestDb();
    // AECI-2039 (0131): the owner's answers on a Sync Service pair cascade too, so a
    // recreate of `claims` would empty `claim_owner_answers` as well.
    expect(inboundOf(t, 'claims')).toEqual([
      ['attestations', 'claim_id', 'CASCADE'],
      // AECI-2139 (0138): AECi's flow corrections cascade with the corrected claim, and
      // a replacement claim's delete nulls the pointer.
      ['claim_aeci_corrections', 'claim_id', 'CASCADE'],
      ['claim_aeci_corrections', 'replacement_claim_id', 'SET NULL'],
      ['claim_owner_answers', 'claim_id', 'CASCADE'],
      ['claim_threads', 'claim_id', 'SET NULL'],
      // AECI-2042 (0132): a data flow report names one claim, and goes with it.
      ['sync_service_pair_contests', 'claim_id', 'CASCADE'],
    ]);
    t.dispose();
  });

  it('pins the tables that cascade INTO claim_threads, and keeps both children leaves', async () => {
    // A recreate of `claim_threads` in drizzle-kit's generated order deletes every
    // message and read marker. That is why its CHECKs are hand-written column
    // constraints, not a table-level `check()` in `schema.ts` (`migration-0100.spec.ts`).
    const t = await makeTestDb();
    expect(inboundOf(t, 'claim_threads')).toEqual([
      ['claim_thread_messages', 'thread_id', 'CASCADE'],
      ['claim_thread_reads', 'thread_id', 'CASCADE'],
    ]);
    expect(inboundOf(t, 'claim_thread_messages')).toEqual([]);
    expect(inboundOf(t, 'claim_thread_reads')).toEqual([]);
    t.dispose();
  });

  it('keeps a thread when its claim goes, drops it whole, and refuses a vendor delete', async () => {
    const t = await makeTestDb();
    await seedClaimPrereqs(t);
    const run = (q: string, ...args: unknown[]) => t.raw.prepare(q).run(...args);
    const count = (table: string) =>
      (t.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const at = '2026-10-29T00:00:00.000Z';
    await t.db.insert(vendors).values([
      { id: 'va', slug: 'va', companyName: 'A' },
      { id: 'vb', slug: 'vb', companyName: 'B' },
    ]);
    await t.db
      .insert(claims)
      .values({ id: 'c1', integrationId: 'i1', dataObjectId: 'd1', direction: 'a_to_b' });
    run(`INSERT INTO profiles (id, created_at, updated_at) VALUES ('u1', ?, ?)`, at, at);
    run(
      `INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, created_at)
         VALUES ('t1', 'c1', 'va', 'vb', ?)`,
      at,
    );
    run(
      `INSERT INTO claim_thread_messages (id, thread_id, author_profile_id, author_vendor_id, body, created_at)
         VALUES ('m1', 't1', 'u1', 'va', 'Hello', ?)`,
      at,
    );
    run(
      `INSERT INTO claim_thread_reads (thread_id, profile_id, read_at) VALUES ('t1', 'u1', ?)`,
      at,
    );

    // One thread per claim.
    expect(() =>
      run(
        `INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, created_at)
           VALUES ('t2', 'c1', 'va', 'vb', ?)`,
        at,
      ),
    ).toThrow(/UNIQUE/);

    // NO ACTION: neither company can be deleted while a thread names it.
    expect(() => run(`DELETE FROM vendors WHERE id = 'va'`)).toThrow(/FOREIGN KEY/);
    expect(() => run(`DELETE FROM vendors WHERE id = 'vb'`)).toThrow(/FOREIGN KEY/);

    // The claim goes. The thread and its message stay, with `claim_id` NULL.
    run(`DELETE FROM claims WHERE id = 'c1'`);
    expect(t.raw.prepare(`SELECT claim_id FROM claim_threads WHERE id = 't1'`).get()).toEqual({
      claim_id: null,
    });
    expect(count('claim_thread_messages')).toBe(1);

    // The person goes. The message stays with its company. The read marker goes.
    run(`DELETE FROM profiles WHERE id = 'u1'`);
    expect(
      t.raw.prepare(`SELECT author_profile_id, author_vendor_id FROM claim_thread_messages`).get(),
    ).toEqual({ author_profile_id: null, author_vendor_id: 'va' });
    expect(count('claim_thread_reads')).toBe(0);

    // The thread goes (the retention sweep). Its messages go with it.
    run(`DELETE FROM claim_threads WHERE id = 't1'`);
    expect(count('claim_thread_messages')).toBe(0);
    t.dispose();
  });

  it('pins every inbound foreign key of vendor_requests and listing_requests — AECI-1397', async () => {
    // A recreate of either table fires these SET NULLs, and `PRAGMA defer_foreign_keys`
    // does not stop it (`docs/migrations.md` §3.3a). The nulls cut each vendor-terms
    // acceptance from its claim or listing request, and those links are legal evidence
    // (`DATABASE_SCHEMA.md` §8.6d). `0094` dropped `plan_interest` with plain DROP
    // COLUMNs for that reason. When this list changes, re-plan the next recreate first.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT f."table" AS parent, m.name, f."from" AS col, f.on_delete AS onDelete
           FROM sqlite_master m, pragma_foreign_key_list(m.name) f
          WHERE m.type = 'table'
            AND m.name NOT LIKE 'sqlite_%'
            AND f."table" IN ('vendor_requests', 'listing_requests')
          ORDER BY f."table", m.name, f."from"`,
      )
      .all();
    expect(inbound).toEqual([
      {
        parent: 'listing_requests',
        name: 'agreement_acceptances',
        col: 'listing_request_id',
        onDelete: 'SET NULL',
      },
      {
        parent: 'vendor_requests',
        name: 'agreement_acceptances',
        col: 'vendor_request_id',
        onDelete: 'SET NULL',
      },
      {
        parent: 'vendor_requests',
        name: 'vendor_requests',
        col: 'duplicate_of_request_id',
        onDelete: 'SET NULL',
      },
    ]);
    t.dispose();
  });

  it('pins every inbound foreign key of products, SET NULL included — AECI-1350', async () => {
    // A recreate of `products` fires every inbound ON DELETE action, and
    // `PRAGMA defer_foreign_keys` does not stop it (`docs/migrations.md` §3.3a). The
    // CASCADE children lose rows. The SET NULL children lose a pointer, and one of
    // those pointers is commercial state: `licenses.assigned_product_id` (0073). A
    // generated-order recreate would unassign every license, and after AECI-1355 a
    // product's plan resolves from its assigned license, so every product would lose
    // Managed. When this list changes, re-plan the next `products` recreate first.
    const t = await makeTestDb();
    const inbound = t.raw
      .prepare(
        `SELECT m.name, f."from" AS col, f.on_delete AS onDelete
           FROM sqlite_master m, pragma_foreign_key_list(m.name) f
          WHERE m.type = 'table'
            AND m.name NOT LIKE 'sqlite_%'
            AND f."table" = 'products'
          ORDER BY m.name, f."from"`,
      )
      .all();
    expect(inbound).toContainEqual({
      name: 'licenses',
      col: 'assigned_product_id',
      onDelete: 'SET NULL',
    });
    // The whole list, every action. A new CASCADE child needs a carry table; a new
    // SET NULL child needs the same question asked of its null.
    expect(
      (inbound as { name: string; col: string; onDelete: string }[]).map((r) => [
        r.name,
        r.col,
        r.onDelete,
      ]),
    ).toEqual([
      ['connector_catalogs', 'connector_product_id', 'CASCADE'],
      ['connector_evidenced_pairs', 'connector_product_id', 'CASCADE'],
      ['connector_evidenced_pairs', 'product_a_id', 'CASCADE'],
      ['connector_evidenced_pairs', 'product_b_id', 'CASCADE'],
      ['connector_stub_mappings', 'product_id', 'SET NULL'],
      ['integrations', 'powered_by_product_id', 'NO ACTION'],
      ['integrations', 'source_product_id', 'CASCADE'],
      ['integrations', 'target_product_id', 'CASCADE'],
      ['licenses', 'assigned_product_id', 'SET NULL'],
      // AECI-940 (0163): outbound click totals. A recreate NULLs the entity columns and
      // keeps every row. The raw source key stays, so a re-post fills them again.
      ['outbound_click_daily', 'pair_product_a_id', 'SET NULL'],
      ['outbound_click_daily', 'pair_product_b_id', 'SET NULL'],
      ['outbound_click_daily', 'product_id', 'SET NULL'],
      // AECI-2262 (0148): the derived daily rollup. A recreate empties it; the nightly
      // run and the classification backfill rebuild it from `page_views`.
      ['page_view_product_daily', 'product_id', 'CASCADE'],
      ['page_views', 'pair_product_a_id', 'NO ACTION'],
      ['page_views', 'pair_product_b_id', 'NO ACTION'],
      ['page_views', 'product_id', 'NO ACTION'],
      ['product_audiences', 'product_id', 'CASCADE'],
      ['product_categories', 'product_id', 'CASCADE'],
      // AECI-2343 (0147): a module's or platform's data list goes with the product.
      ['product_data_objects', 'product_id', 'CASCADE'],
      ['product_extensions', 'host_product_id', 'CASCADE'],
      ['product_extensions', 'product_id', 'CASCADE'],
      ['product_phases', 'product_id', 'CASCADE'],
      ['product_trades', 'product_id', 'CASCADE'],
      ['product_vendors', 'product_id', 'CASCADE'],
      ['product_versions', 'product_id', 'CASCADE'],
      ['reviews', 'product_id', 'CASCADE'],
      // AECI-936 (0161): search-console per-URL rows. A recreate NULLs the entity
      // columns and keeps every row. The URL stays, so the resolver can fill them again.
      ['search_console_daily', 'pair_product_a_id', 'SET NULL'],
      ['search_console_daily', 'pair_product_b_id', 'SET NULL'],
      ['search_console_daily', 'product_id', 'SET NULL'],
      ['search_console_query_windows', 'pair_product_a_id', 'SET NULL'],
      ['search_console_query_windows', 'pair_product_b_id', 'SET NULL'],
      ['search_console_query_windows', 'product_id', 'SET NULL'],
      ['search_console_url_status', 'pair_product_a_id', 'SET NULL'],
      ['search_console_url_status', 'pair_product_b_id', 'SET NULL'],
      ['search_console_url_status', 'product_id', 'SET NULL'],
      // AECI-2216 (0152): a saved product goes with a product deleted outright
      // (`MY_STACK_SPEC.md` §3). A `products` recreate would wipe every reader's list.
      ['stack_items', 'product_id', 'CASCADE'],
      // AECI-2042 (0132): a veto keeps its pair key; a product delete ends it with the key.
      ['sync_service_pair_vetoes', 'connector_product_id', 'CASCADE'],
      ['sync_service_pair_vetoes', 'product_a_id', 'CASCADE'],
      ['sync_service_pair_vetoes', 'product_b_id', 'CASCADE'],
    ]);
    t.dispose();
  });

  it('keeps `integration_endpoint_moves` free of foreign keys — AECI-991', async () => {
    // The redirect is keyed on the pair the edge moved AWAY from, so a foreign key to
    // either endpoint is a delete of the redirect whenever that endpoint retires. Both
    // columns carried `REFERENCES products(id) ON DELETE CASCADE` until 0041, and a
    // merge-then-retire (AECI-809) silently took all 44 Autodesk Construction Cloud
    // move rows with the retracted product — 44 indexed pair URLs 404ing instead of
    // 301ing, with nothing logged.
    //
    // Re-adding an FK here would look like tightening integrity. It is the opposite:
    // the row's whole purpose is to outlive the rows it names.
    const t = await makeTestDb();
    const fks = t.raw
      .prepare(`SELECT * FROM pragma_foreign_key_list('integration_endpoint_moves')`)
      .all();
    expect(fks).toEqual([]);
    t.dispose();
  });

  it('rejects every out-of-vocabulary connector-lane enum value', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    await t.db
      .insert(connectorStubs)
      .values({ id: 's1', catalogId: 'cat1', slug: 'adp', ...stubStamps });

    await expect(
      t.db
        .update(connectorCatalogs)
        .set({ managedBy: 'partner' })
        .where(eq(connectorCatalogs.id, 'cat1')),
    ).rejects.toThrow();
    await expect(
      t.db
        .insert(connectorStubMappings)
        .values({ id: 'm1', stubId: 's1', catalogId: 'cat1', status: 'pending' }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(connectorStubMappings).values({
        id: 'm2',
        stubId: 's1',
        catalogId: 'cat1',
        status: 'mapped',
        confidence: 'certain',
      }),
    ).rejects.toThrow();
    // `connector_pairs.surface`. AECI-906 widened this CHECK to four values, and the
    // name of this test claims EVERY connector-lane enum, so it belongs here as well
    // as in `migration-0032.spec.ts` — that file guards the recreate, this one guards
    // the vocabulary the current schema enforces.
    await t.db
      .insert(connectorStubs)
      .values({ id: 's2', catalogId: 'cat1', slug: 'sage', ...stubStamps });
    await expect(
      t.db.insert(connectorPairs).values({
        id: 'pr-bad',
        catalogId: 'cat1',
        stubAId: 's1',
        stubBId: 's2',
        surface: 'inferred',
        ...stubStamps,
      }),
    ).rejects.toThrow();
    t.dispose();
  });

  it('deliberately ACCEPTS unfamiliar scraper vocabulary — those columns are uncontrained', async () => {
    const t = await makeTestDb();
    await seedCatalog(t);
    await t.db
      .insert(connectorStubs)
      .values({ id: 's1', catalogId: 'cat1', slug: 'adp', ...stubStamps });

    // The inverse of the test above, and the more valuable half: `surface_role`,
    // `index_kind` and `direction_role` carry NO CHECK, on purpose. They are scraper
    // vocabulary with a demonstrated history of moving (the review app added `all`
    // only after the 2026-08-27 Aquifer/Kroo survey), and a CHECK change on D1 is a
    // destructive table recreate. If someone "tightens" these later, this test is
    // what tells them it was a decision rather than an omission.
    await t.db.insert(connectorCatalogSurfaces).values({
      id: 'sf',
      catalogId: 'cat1',
      surfaceRole: 'partner-directory',
      indexKind: 'graphql',
    });
    await t.db
      .update(connectorStubs)
      .set({ directionRole: 'inbound' })
      .where(eq(connectorStubs.id, 's1'));
    expect((await t.db.select().from(connectorCatalogSurfaces))[0]?.surfaceRole).toBe(
      'partner-directory',
    );
    t.dispose();
  });

  it('refuses an evidenced pair whose connector is one of its own endpoints (§13.2a)', async () => {
    const t = await makeTestDb();
    await t.db.insert(products).values([
      { id: 'aqu', slug: 'aquifer', name: 'Aquifer', productRole: 'connector' },
      { id: 'zzz', slug: 'sage-300', name: 'Sage 300' },
    ]);

    // Review-side Convention A stores "product X ships a connector on platform C" as
    // ONE edge whose powered_by IS an endpoint — ~152 of the 308 iPaaS rows. Those
    // stay in the DIRECT list; letting one in renders "Via Aquifer → Aquifer".
    await expect(
      t.db.insert(connectorEvidencedPairs).values({
        id: 'e1',
        connectorProductId: 'aqu',
        productAId: 'aqu',
        productBId: 'zzz',
      }),
    ).rejects.toThrow();
    t.dispose();
  });

  it('canonicalises the evidenced pair and keeps orientation on `direction`', async () => {
    const t = await makeTestDb();
    await t.db.insert(products).values([
      { id: 'aaa', slug: 'acumatica', name: 'Acumatica' },
      { id: 'bbb', slug: 'procore', name: 'Procore' },
      { id: 'ccc', slug: 'agave', name: 'Agave', productRole: 'connector' },
    ]);

    await t.db.insert(connectorEvidencedPairs).values({
      id: 'e1',
      connectorProductId: 'ccc',
      productAId: 'aaa',
      productBId: 'bbb',
      direction: 'a_to_b',
      listingUrl: 'https://useagave.com/integrations/procore',
    });
    const [row] = await t.db.select().from(connectorEvidencedPairs);
    expect(row?.maintainedBy).toBe('aeci');
    expect(row?.lastReviewedAt).toBeNull();

    // Reversed endpoints would defeat per-connector pair uniqueness.
    await expect(
      t.db
        .insert(connectorEvidencedPairs)
        .values({ id: 'e2', connectorProductId: 'ccc', productAId: 'bbb', productBId: 'aaa' }),
    ).rejects.toThrow();
    // Same pair, same connector — the uniqueness this table exists to express.
    await expect(
      t.db
        .insert(connectorEvidencedPairs)
        .values({ id: 'e3', connectorProductId: 'ccc', productAId: 'aaa', productBId: 'bbb' }),
    ).rejects.toThrow();
    // `direction` reuses claims' vocabulary rather than inventing a second one.
    await expect(
      t.db.insert(connectorEvidencedPairs).values({
        id: 'e4',
        connectorProductId: 'ccc',
        productAId: 'aaa',
        productBId: 'bbb',
        direction: 'a_to_b',
      }),
    ).rejects.toThrow();
    t.dispose();
  });
});

describe('billing accounts and licenses (AECI-1350)', () => {
  async function seed(t: TestDb): Promise<void> {
    await t.db.insert(vendors).values({ id: 'v1', slug: 'acme', companyName: 'Acme' });
    await t.db.insert(products).values([
      { id: 'p1', slug: 'acme-one', name: 'Acme One', promotionStatus: 'promoted' },
      { id: 'p2', slug: 'acme-two', name: 'Acme Two', promotionStatus: 'promoted' },
    ]);
    await t.db.insert(billingAccounts).values({ id: 'ba1', vendorId: 'v1', name: 'Acme' });
  }

  const license = (id: string, productId: string | null, endedAt: string | null = null) => ({
    id,
    billingAccountId: 'ba1',
    source: 'complimentary',
    startsAt: '2026-10-14T00:00:00.000Z',
    endsAt: '2027-01-31T00:00:00.000Z',
    endedAt,
    assignedProductId: productId,
    assignedAt: productId ? '2026-10-14T00:00:00.000Z' : null,
  });

  it('defaults both flags to false and keeps one billing account per vendor', async () => {
    const t = await makeTestDb();
    try {
      await seed(t);
      await t.db.insert(licenses).values(license('l1', null));
      const [row] = await t.db.select().from(licenses);
      expect(row?.releaseAtRenewal).toBe(false);
      expect(row?.cancelAtTermEnd).toBe(false);
      await expect(
        t.db.insert(billingAccounts).values({ id: 'ba2', vendorId: 'v1', name: 'Acme again' }),
      ).rejects.toThrow();
    } finally {
      t.dispose();
    }
  });

  it('NULLs assigned_product_id on product delete and keeps the license', async () => {
    const t = await makeTestDb();
    try {
      await seed(t);
      await t.db.insert(licenses).values(license('l1', 'p1'));
      await t.db.delete(products).where(eq(products.id, 'p1'));
      const rows = await t.db.select().from(licenses);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.assignedProductId).toBeNull();
    } finally {
      t.dispose();
    }
  });

  it('rejects two live licenses on one product, allows one ended plus one live', async () => {
    const t = await makeTestDb();
    try {
      await seed(t);
      await t.db.insert(licenses).values(license('l1', 'p1'));
      await expect(t.db.insert(licenses).values(license('l2', 'p1'))).rejects.toThrow();

      // An ended license keeps its assignment as history; a new live one may join it.
      await t.db.insert(licenses).values(license('l3', 'p2', '2026-10-01T00:00:00.000Z'));
      await t.db.insert(licenses).values(license('l4', 'p2'));
      // Unassigned live licenses never collide (NULLs are distinct in a unique index).
      await t.db.insert(licenses).values([license('l5', null), license('l6', null)]);
      expect(await t.db.select().from(licenses)).toHaveLength(5);
    } finally {
      t.dispose();
    }
  });

  it('refuses a vendor delete while it holds a billing account (NO ACTION)', async () => {
    const t = await makeTestDb();
    try {
      await seed(t);
      await expect(t.db.delete(vendors).where(eq(vendors.id, 'v1'))).rejects.toThrow();
    } finally {
      t.dispose();
    }
  });
});

// AECI-1352: the reconcile is order-free. Two batches built from ONE pre-read (the
// concurrent case: two admins, or a webhook beside the daily job) and committed in
// either order leave `vendors.verified` equal to EXISTS(live license). The builders'
// `verifiedFlipped` predictions can be wrong here; the SQL must not be.
describe('license mirror reconcile under concurrent batches (AECI-1352)', () => {
  const NOW = '2026-10-14T12:00:00.000Z';

  async function seed(t: TestDb, liveIds: string[]): Promise<void> {
    await t.db.insert(vendors).values({ id: 'v1', slug: 'acme', companyName: 'Acme' });
    await t.db.insert(billingAccounts).values({ id: 'ba1', vendorId: 'v1', name: 'Acme' });
    for (const id of liveIds) {
      await t.db.insert(licenses).values({
        id,
        billingAccountId: 'ba1',
        source: 'complimentary',
        startsAt: '2026-10-01T00:00:00.000Z',
      });
    }
    await t.db
      .update(vendors)
      .set({ verified: liveIds.length > 0 })
      .where(eq(vendors.id, 'v1'));
  }

  async function context(t: TestDb) {
    const [vendor] = await t.db.select().from(vendors).where(eq(vendors.id, 'v1'));
    return {
      vendorId: 'v1',
      now: NOW,
      actorId: null,
      actorType: 'system' as const,
      vendorLicenses: await loadVendorLicenses(t.db, 'v1'),
      vendorWasVerified: vendor!.verified,
    };
  }

  async function mirrorMatchesTruth(t: TestDb): Promise<boolean> {
    const [vendor] = await t.db.select().from(vendors).where(eq(vendors.id, 'v1'));
    const live = (await t.db.select().from(licenses)).some((l) => l.endedAt === null);
    return vendor!.verified === live;
  }

  const apply = (t: TestDb, batch: LicenseBatch) => t.db.batch(batch.stmts as BatchTuple);

  it.each([
    ['end first', false],
    ['grant first', true],
  ])('a grant and an end of the last live license, %s', async (_label, grantFirst) => {
    const t = await makeTestDb();
    try {
      await seed(t, ['l1']);
      const ctx = await context(t);
      const end = endLicensesStatements(t.db, {
        ...ctx,
        target: { licenseIds: ['l1'] },
        endReason: 'lapsed',
      });
      const grant = grantLicensesStatements(t.db, {
        ...ctx,
        billingAccountId: 'ba1',
        count: 1,
        licenseSource: 'complimentary',
        endsAt: '2027-10-14',
      });
      // From the shared pre-read, the end predicts a flip and the grant none.
      expect(end.verifiedFlipped).toBe(true);
      expect(grant.verifiedFlipped).toBe(false);

      for (const batch of grantFirst ? [grant, end] : [end, grant]) {
        await apply(t, batch);
        expect(await mirrorMatchesTruth(t)).toBe(true);
      }
      const [vendor] = await t.db.select().from(vendors).where(eq(vendors.id, 'v1'));
      expect(vendor!.verified).toBe(true);
    } finally {
      t.dispose();
    }
  });

  it('two ends of the two live licenses, each predicting no flip, clear the mirror', async () => {
    const t = await makeTestDb();
    try {
      await seed(t, ['l1', 'l2']);
      const ctx = await context(t);
      const endOne = endLicensesStatements(t.db, {
        ...ctx,
        target: { licenseIds: ['l1'] },
        endReason: 'lapsed',
      });
      const endTwo = endLicensesStatements(t.db, {
        ...ctx,
        target: { licenseIds: ['l2'] },
        endReason: 'released',
      });
      // Each sees the other license still live, so neither predicts the flip.
      expect(endOne.verifiedFlipped).toBe(false);
      expect(endTwo.verifiedFlipped).toBe(false);

      await apply(t, endOne);
      expect(await mirrorMatchesTruth(t)).toBe(true);
      await apply(t, endTwo);
      expect(await mirrorMatchesTruth(t)).toBe(true);
      const [vendor] = await t.db.select().from(vendors).where(eq(vendors.id, 'v1'));
      expect(vendor!.verified).toBe(false);
      expect(vendor!.updatedAt).toBe(NOW);
    } finally {
      t.dispose();
    }
  });
});

// AECI-1353 (E1.4): the local seed's licenses agree with the mirror. A fresh local D1
// has no vendor whose `verified` disagrees with EXISTS(live license), and re-seeding
// changes nothing. Since AECI-1358 the license values are inline in the seed files.
describe('seed files: billing accounts and licenses agree with the mirror (AECI-1353)', () => {
  async function seeded(): Promise<TestDb> {
    const t = await makeTestDb();
    // The `db:seed:local` order, up to the two files that carry licenses.
    for (const file of [
      'taxonomy.sql',
      'data-objects.sql',
      'trades.sql',
      'catalog.sql',
      'phase2-fixtures.sql',
    ]) {
      applySeedFile(t, file);
    }
    return t;
  }

  async function state(t: TestDb) {
    const [accounts, rows] = await Promise.all([
      t.db.select().from(billingAccounts),
      t.db.select().from(licenses),
    ]);
    return { accounts, rows };
  }

  it('leaves no vendor whose verified disagrees with EXISTS(live license)', async () => {
    const t = await seeded();
    try {
      const drift = t.raw
        .prepare(
          `SELECT v.slug FROM vendors v
            WHERE v.verified <> EXISTS (
              SELECT 1 FROM licenses l JOIN billing_accounts b ON b.id = l.billing_account_id
               WHERE b.vendor_id = v.id AND l.ended_at IS NULL)`,
        )
        .all();
      expect(drift).toEqual([]);
    } finally {
      t.dispose();
    }
  });

  it('re-applying the seeds is idempotent', async () => {
    const t = await seeded();
    try {
      const before = await state(t);
      applySeedFile(t, 'catalog.sql');
      applySeedFile(t, 'phase2-fixtures.sql');
      const after = await state(t);
      expect(after.accounts.map((a) => a.id).sort()).toEqual(
        before.accounts.map((a) => a.id).sort(),
      );
      expect(after.rows.map((l) => l.id).sort()).toEqual(before.rows.map((l) => l.id).sort());
    } finally {
      t.dispose();
    }
  });
});

describe('self-reported attribution columns (AECI-1063)', () => {
  const TABLES = ['vendor_requests', 'listing_requests', 'mailing_list', 'feedback'];

  it('adds nullable found_via and found_via_detail to all four tables, with no CHECK', async () => {
    const t = await makeTestDb();
    for (const table of TABLES) {
      const cols = t.raw
        .prepare(
          `SELECT name, type, "notnull" AS nn, dflt_value AS dflt
             FROM pragma_table_info(?) WHERE name IN ('found_via', 'found_via_detail')
            ORDER BY name`,
        )
        .all(table);
      expect(cols, table).toEqual([
        { name: 'found_via', type: 'TEXT', nn: 0, dflt: null },
        { name: 'found_via_detail', type: 'TEXT', nn: 0, dflt: null },
      ]);
      const ddl = t.raw
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(table) as { sql: string };
      expect(ddl.sql, table).not.toMatch(/CHECK\s*\([^)]*found_via/i);
    }
    t.dispose();
  });

  it('0097 is ADD COLUMN only, so it recreates nothing (docs/migrations.md §0)', () => {
    // `vendor_requests` and `listing_requests` have SET NULL children that hold the
    // vendor-terms evidence. A recreate here would cut them (see the AECI-1397 pin).
    const sqlText = readFileSync(join(process.cwd(), 'migrations', '0097_found_via.sql'), 'utf8');
    const statements = sqlText
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(8);
    for (const statement of statements) {
      expect(statement).toMatch(/^ALTER TABLE `\w+` ADD `found_via(_detail)?` text;$/);
    }
    expect(sqlText).not.toMatch(/__new_|DROP TABLE/i);
  });
});

// AECI-1788: the connector-lists fixture. It seeds the shapes
// `products-connector-lists.spec.ts` asserts against, so the e2e never skips.
// Its stored counts must follow the canonical rule, or the count-drift check and the
// facts card would disagree with what the page lists.
describe('seed/connector-lists-fixtures.sql (AECI-1788)', () => {
  it('applies to a fresh database with counts that match the recompute rule, twice', async () => {
    const t = await makeTestDb();
    try {
      applySeedFile(t, 'connector-lists-fixtures.sql');
      expect(await findProductCountDrift(t.db)).toEqual([]);
      const count = (query: string) => (t.raw.prepare(query).get() as { n: number }).n;
      expect(count(`SELECT COUNT(*) AS n FROM products WHERE slug LIKE 'fixture-%'`)).toBe(29);
      // The two shapes the e2e needs: more than 20 powered pairs, and a Via lane past 20 rows.
      expect(
        count(`SELECT COUNT(*) AS n FROM connector_evidenced_pairs e JOIN products c
                 ON c.id = e.connector_product_id WHERE c.slug = 'fixture-connector-hub'`),
      ).toBe(39);
      expect(
        count(`SELECT integration_count AS n FROM products WHERE slug = 'fixture-hybrid-via'`),
      ).toBe(46);
      applySeedFile(t, 'connector-lists-fixtures.sql');
      expect(count(`SELECT COUNT(*) AS n FROM products WHERE slug LIKE 'fixture-%'`)).toBe(29);
      expect(count(`SELECT COUNT(*) AS n FROM connector_evidenced_pairs`)).toBe(60);
      expect(await findProductCountDrift(t.db)).toEqual([]);
    } finally {
      t.dispose();
    }
  });
});

// AECI-936 (0161): the search-console per-URL tables. Every entity column is
// `ON DELETE SET NULL`, so a retraction detaches the entity and keeps the row: the
// tables are the only copy of what the engines reported. drizzle-kit has dropped an
// `ON DELETE` clause before (AECI-607), so the clause is pinned on the real migration.
describe('search-console tables (AECI-936)', () => {
  const TABLES = [
    'search_console_daily',
    'search_console_query_windows',
    'search_console_url_status',
  ] as const;

  it('declares every entity FK ON DELETE SET NULL, and the ledger has none', async () => {
    const t = await makeTestDb();
    try {
      for (const table of TABLES) {
        const fks = t.raw
          .prepare(
            `SELECT f."from" AS col, f."table" AS parent, f.on_delete AS onDelete
               FROM pragma_foreign_key_list(?) f ORDER BY f."from"`,
          )
          .all(table);
        expect(fks, table).toEqual([
          { col: 'pair_product_a_id', parent: 'products', onDelete: 'SET NULL' },
          { col: 'pair_product_b_id', parent: 'products', onDelete: 'SET NULL' },
          { col: 'product_id', parent: 'products', onDelete: 'SET NULL' },
          { col: 'vendor_id', parent: 'vendors', onDelete: 'SET NULL' },
        ]);
      }
      expect(
        t.raw
          .prepare(`SELECT count(*) AS n FROM pragma_foreign_key_list('search_console_pulls')`)
          .get(),
      ).toEqual({ n: 0 });
      expect(
        t.raw
          .prepare(
            `SELECT count(*) AS n FROM pragma_foreign_key_list('search_console_window_pulls')`,
          )
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      t.dispose();
    }
  });

  it('keeps the rows and their URLs when the product and vendor are deleted', async () => {
    const t = await makeTestDb();
    try {
      await t.db.insert(products).values([
        { id: 'p-a', slug: 'alpha', name: 'Alpha', promotionStatus: 'promoted' },
        { id: 'p-b', slug: 'beta', name: 'Beta', promotionStatus: 'promoted' },
      ]);
      await t.db.insert(vendors).values({ id: 'v-1', slug: 'acme', companyName: 'Acme' });
      const W = 'https://www.aecintegrations.com';
      const insert = (table: string, cols: string, values: string) =>
        t.raw.exec(`INSERT INTO ${table} (${cols}) VALUES ${values}`);
      insert(
        'search_console_daily',
        'day, engine, host, url, product_id, vendor_id, pair_product_a_id, pair_product_b_id, impressions, clicks, fetched_at',
        `('2026-11-01', 'google', 'www.aecintegrations.com', '${W}/products/alpha', 'p-a', NULL, NULL, NULL, 10, 1, 'x'),
         ('2026-11-01', 'google', 'www.aecintegrations.com', '${W}/vendors/acme', NULL, 'v-1', NULL, NULL, 5, 0, 'x'),
         ('2026-11-01', 'google', 'www.aecintegrations.com', '${W}/products/alpha/integrations/beta', NULL, NULL, 'p-a', 'p-b', 3, 0, 'x')`,
      );
      insert(
        'search_console_url_status',
        'engine, url, host, product_id, checked_at',
        `('google', '${W}/products/alpha', 'www.aecintegrations.com', 'p-a', 'x')`,
      );
      insert(
        'search_console_query_windows',
        'engine, host, url, window_end, window_start, distinct_queries, named_clicks, named_impressions, top_queries, vendor_id, fetched_at',
        `('google', 'www.aecintegrations.com', '${W}/vendors/acme', '2026-11-03', '2026-10-07', 1, 0, 5, '[]', 'v-1', 'x')`,
      );

      t.raw.exec(`DELETE FROM products WHERE id = 'p-a'; DELETE FROM vendors WHERE id = 'v-1';`);

      const rows = t.raw
        .prepare(
          `SELECT url, product_id, vendor_id, pair_product_a_id, pair_product_b_id
             FROM search_console_daily ORDER BY url`,
        )
        .all();
      expect(rows).toEqual([
        {
          url: `${W}/products/alpha`,
          product_id: null,
          vendor_id: null,
          pair_product_a_id: null,
          pair_product_b_id: null,
        },
        // The pair row loses only the deleted side.
        {
          url: `${W}/products/alpha/integrations/beta`,
          product_id: null,
          vendor_id: null,
          pair_product_a_id: null,
          pair_product_b_id: 'p-b',
        },
        {
          url: `${W}/vendors/acme`,
          product_id: null,
          vendor_id: null,
          pair_product_a_id: null,
          pair_product_b_id: null,
        },
      ]);
      expect(t.raw.prepare(`SELECT product_id FROM search_console_url_status`).get()).toEqual({
        product_id: null,
      });
      expect(t.raw.prepare(`SELECT vendor_id FROM search_console_query_windows`).get()).toEqual({
        vendor_id: null,
      });
    } finally {
      t.dispose();
    }
  });

  it('applies the seed twice without growing', async () => {
    const t = await makeTestDb();
    try {
      applySeedFile(t, 'search-console-fixtures.sql');
      applySeedFile(t, 'search-console-fixtures.sql');
      const n = (table: string) =>
        (t.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(n('search_console_daily')).toBe(9);
      expect(n('search_console_pulls')).toBe(5);
      expect(n('search_console_url_status')).toBe(3);
      expect(n('search_console_query_windows')).toBe(2);
      expect(n('search_console_window_pulls')).toBe(2);
    } finally {
      t.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// The async seeding and query API (AECI-2615)
// ---------------------------------------------------------------------------

describe('async seeding and query API (AECI-2615)', () => {
  const AT = '2026-10-01T00:00:00.000Z';

  it('runs, reads one row, reads every row and reports changes', async () => {
    const t = await makeTestDb();
    try {
      await t.exec(
        `INSERT INTO page_views (path, created_at) VALUES ('/a', '${AT}');
         INSERT INTO page_views (path, created_at) VALUES ('/b', '${AT}');`,
      );
      expect(
        await t.run(`UPDATE page_views SET concrete_path = path WHERE path = ?`, '/a'),
      ).toEqual({ changes: 1 });
      expect(
        await t.get(`SELECT path, concrete_path FROM page_views WHERE path = ?`, '/a'),
      ).toEqual({ path: '/a', concrete_path: '/a' });
      expect(await t.get(`SELECT path FROM page_views WHERE path = ?`, '/none')).toBeUndefined();
      expect(await t.all<{ path: string }>(`SELECT path FROM page_views ORDER BY path`)).toEqual([
        { path: '/a' },
        { path: '/b' },
      ]);
    } finally {
      t.dispose();
    }
  });

  it('binds JS booleans as 1 and 0, positional and named', async () => {
    const t = await makeTestDb();
    try {
      await t.run(
        `INSERT INTO page_views (path, is_bot, created_at) VALUES (?, ?, ?)`,
        '/t',
        true,
        AT,
      );
      await t.run(`INSERT INTO page_views (path, is_bot, created_at) VALUES (@path, @bot, @at)`, {
        path: '/f',
        bot: false,
        at: AT,
      });
      expect(await t.all(`SELECT path, is_bot FROM page_views ORDER BY path`)).toEqual([
        { path: '/f', is_bot: 0 },
        { path: '/t', is_bot: 1 },
      ]);
      // Drizzle reads the same rows back as booleans.
      const rows = await t.db
        .select({ path: pageViews.path, isBot: pageViews.isBot })
        .from(pageViews)
        .orderBy(pageViews.path);
      expect(rows).toEqual([
        { path: '/f', isBot: false },
        { path: '/t', isBot: true },
      ]);
    } finally {
      t.dispose();
    }
  });

  it('returns rows as arrays from values, keeping two columns with the same name', async () => {
    const t = await makeTestDb();
    try {
      expect(await t.values(`SELECT 1 AS n, 2 AS n`)).toEqual([[1, 2]]);
      expect(await t.all(`SELECT 1 AS n, 2 AS n`)).toEqual([{ n: 2 }]);
    } finally {
      t.dispose();
    }
  });

  it('runs a reader or a writer through query', async () => {
    const t = await makeTestDb();
    try {
      expect(
        await t.query(`INSERT INTO page_views (path, created_at) VALUES (?, ?)`, '/q', AT),
      ).toEqual({ rows: [], changes: 1 });
      expect(await t.query(`SELECT path FROM page_views`)).toEqual({
        rows: [{ path: '/q' }],
        changes: 0,
      });
    } finally {
      t.dispose();
    }
  });

  it('commits a transaction, and rolls every statement back when it throws', async () => {
    const t = await makeTestDb();
    try {
      expect(
        await t.transaction(async () => {
          await t.run(`INSERT INTO page_views (path, created_at) VALUES ('/kept', ?)`, AT);
          return 'done';
        }),
      ).toBe('done');
      const boom = new Error('boom');
      await expect(
        t.transaction(async () => {
          await t.run(`INSERT INTO page_views (path, created_at) VALUES ('/lost', ?)`, AT);
          throw boom;
        }),
      ).rejects.toBe(boom);
      await expect(
        t.transaction(async () => {
          await t.exec(
            `INSERT INTO page_views (path, created_at) VALUES ('/lost', '${AT}');
             INSERT INTO page_views (path) VALUES ('/no-created-at');`,
          );
        }),
      ).rejects.toThrow(/NOT NULL/);
      expect(await t.all(`SELECT path FROM page_views`)).toEqual([{ path: '/kept' }]);
    } finally {
      t.dispose();
    }
  });

  it('tells a statement listener the SQL and parameters drizzle and the helpers run', async () => {
    const t = await makeTestDb();
    try {
      const heard: [string, unknown[]][] = [];
      const stop = t.onStatement((sql, params) => {
        heard.push([sql, params]);
      });
      await t.db.select().from(pageViews).where(eq(pageViews.path, '/x'));
      await t.get(`SELECT ? AS v`, true);
      stop();
      await t.get(`SELECT 1`);
      expect(heard).toHaveLength(2);
      expect(heard[0]![0]).toMatch(/from "page_views"/);
      expect(heard[0]![1]).toEqual(['/x']);
      expect(heard[1]).toEqual(['SELECT ? AS v', [1]]);
    } finally {
      t.dispose();
    }
  });

  it('fails the statement when a listener throws', async () => {
    const t = await makeTestDb();
    try {
      t.onStatement((sql) => {
        if (sql.includes('page_views')) throw new Error('refused');
      });
      await expect(t.db.select().from(pageViews)).rejects.toThrow('refused');
      expect(await t.get(`SELECT 1 AS n`)).toEqual({ n: 1 });
    } finally {
      t.dispose();
    }
  });
});
