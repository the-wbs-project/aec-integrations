/**
 * `scripts/ops/2026-12-spa-entity-backfill/` (AECI-940) against the migrated in-memory D1.
 *
 * The backfill gives an old in-app (SPA) view of a product or vendor page the id ingest
 * gives a new one (`resolveEntity` in `page-view-ingest.ts`): the exact page shape, the
 * current slug, no `slug_redirects`. Plus what only a backfill needs: it stays inside its
 * id range, a re-run changes nothing, it never lands a view on a product that took the
 * slug later, and the projection names what it would write.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pageViews, products, slugRedirects, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';

const DIR = join(process.cwd(), '../../scripts/ops/2026-12-spa-entity-backfill');
const strip = (sql: string) =>
  sql
    .split('\n')
    .filter((l) => !l.startsWith('--'))
    .join('\n');
const PRODUCTS_SQL = strip(readFileSync(join(DIR, 'backfill-products.sql'), 'utf8'));
const VENDORS_SQL = strip(readFileSync(join(DIR, 'backfill-vendors.sql'), 'utf8'));
const PROJECTION_SQL = strip(readFileSync(join(DIR, 'projection.sql'), 'utf8'));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REVIT = u(1);
const LATE = u(2);
const AUTODESK = u(3);
const VIEW_AT = '2026-11-01T00:00:00.000Z';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(products).values([
    { id: REVIT, slug: 'revit', name: 'Revit', createdAt: '2026-01-01T00:00:00.000Z' },
    // Took its slug after the views below were written.
    { id: LATE, slug: 'late', name: 'Late', createdAt: '2026-11-20T00:00:00.000Z' },
  ]);
  await t.db.insert(vendors).values({
    id: AUTODESK,
    slug: 'autodesk',
    companyName: 'Autodesk',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  await t.db
    .insert(slugRedirects)
    .values({ entity: 'product', fromSlug: 'revit-old', toSlug: 'revit' });
});
afterEach(() => t.dispose());

/** One run over `(lo, hi]`, both statements, as run.sh sends them. */
async function runRange(lo: number, hi: number): Promise<number> {
  const sub = (sql: string) => sql.replace('__LO__', String(lo)).replace('__HI__', String(hi));
  return (await t.run(sub(PRODUCTS_SQL))).changes + (await t.run(sub(VENDORS_SQL))).changes;
}

async function seed(rows: Partial<typeof pageViews.$inferInsert>[]): Promise<number[]> {
  const out = await t.db
    .insert(pageViews)
    .values(
      rows.map((r) => ({
        path: r.concretePath ?? '/',
        navigation: 'spa',
        createdAt: VIEW_AT,
        ...r,
      })),
    )
    .returning({ id: pageViews.id });
  return out.map((r) => r.id);
}

async function stored() {
  return t.db
    .select({
      path: pageViews.concretePath,
      navigation: pageViews.navigation,
      productId: pageViews.productId,
      vendorId: pageViews.vendorId,
    })
    .from(pageViews)
    .orderBy(asc(pageViews.id));
}

async function projection() {
  return (await t.all(PROJECTION_SQL)) as { outcome: string; rows: number }[];
}

describe('2026-12-spa-entity-backfill', () => {
  it('names the product or vendor of an old SPA view the way ingest names a new one', async () => {
    await seed([
      { concretePath: '/products/revit' },
      { concretePath: '/vendors/autodesk' },
      { concretePath: '/products/ghost' }, // unknown slug
      { concretePath: '/products/revit-old' }, // retired slug: no redirect lookup
      { concretePath: '/products/revit/review' }, // a sub-page
      { concretePath: '/products/revit/' }, // trailing slash: not the tracker's shape
      { concretePath: '/products/revit/integrations/late' }, // a pair page
      { concretePath: '/PRODUCTS/revit' }, // case matters, as in parseLandingPath
      { concretePath: '/trades/electrical' }, // taxonomy: out of scope
      { concretePath: '/products/late' }, // the product took the slug after the view
      { concretePath: '/products/revit', navigation: 'arrival' }, // not an SPA row
      { concretePath: '/products/revit', navigation: null }, // unknown navigation
      { concretePath: '/vendors/autodesk', productId: REVIT }, // already names an entity
    ]);
    expect(await runRange(0, 1000)).toBe(2);
    expect((await stored()).map((r) => [r.path, r.navigation, r.productId, r.vendorId])).toEqual([
      ['/products/revit', 'spa', REVIT, null],
      ['/vendors/autodesk', 'spa', null, AUTODESK],
      ['/products/ghost', 'spa', null, null],
      ['/products/revit-old', 'spa', null, null],
      ['/products/revit/review', 'spa', null, null],
      ['/products/revit/', 'spa', null, null],
      ['/products/revit/integrations/late', 'spa', null, null],
      ['/PRODUCTS/revit', 'spa', null, null],
      ['/trades/electrical', 'spa', null, null],
      ['/products/late', 'spa', null, null],
      ['/products/revit', 'arrival', null, null],
      ['/products/revit', null, null, null],
      ['/vendors/autodesk', 'spa', REVIT, null],
    ]);
  });

  it('touches only its id range, and a re-run changes nothing', async () => {
    const ids = await seed([
      { concretePath: '/products/revit' },
      { concretePath: '/products/revit' },
      { concretePath: '/products/revit' },
    ]);
    expect(await runRange(ids[0]!, ids[1]!)).toBe(1); // (first, second]: the second row only
    expect((await stored()).map((r) => r.productId)).toEqual([null, REVIT, null]);
    expect(await runRange(ids[0]! - 1, ids[2]!)).toBe(2);
    expect(await runRange(ids[0]! - 1, ids[2]!)).toBe(0);
    expect((await stored()).map((r) => r.productId)).toEqual([REVIT, REVIT, REVIT]);
  });

  it('projects what it would write, and leaves only the rows it cannot name', async () => {
    await seed([
      { concretePath: '/products/revit' },
      { concretePath: '/products/revit' },
      { concretePath: '/vendors/autodesk' },
      { concretePath: '/products/ghost' },
      { concretePath: '/products/late' },
      { concretePath: '/products/revit/review' }, // not a product page: not projected
    ]);
    expect((await projection()).map((r) => [r.outcome, r.rows])).toEqual([
      ['left NULL', 2],
      ['product', 2],
      ['vendor', 1],
    ]);
    await runRange(0, 1000);
    expect((await projection()).map((r) => [r.outcome, r.rows])).toEqual([['left NULL', 2]]);
  });
});
