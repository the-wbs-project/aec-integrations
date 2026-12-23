/**
 * AECI-825 — case-insensitive ordering, proved against a REAL Postgres.
 *
 * These run through `makeTestDb` (the Postgres harness and the baseline schema) and
 * the real list handlers (for integrations, the real ORDER BY builder), not a
 * mocked client. A unit test that only asserted the SQL string would pass while the
 * `lower()` fold did nothing, which is exactly the failure mode worth guarding:
 * the defect is silent, and the endpoint returns 200 either way.
 *
 * Every name here is ASCII. The database locale is open (`AECI_PG_LOCALE`, `C` or
 * `C.UTF-8`, AECI-2596), and both sort ASCII by byte and fold it the same way, so no
 * assertion here depends on which one wins.
 */

import { compareText } from '@aeci/shared/text-sort';
import { CASE_TIE_EXPECTED_IDS, CASE_TIE_ROWS } from '@aeci/shared/text-sort-fixture';
import { asc, desc, sql, type SQL } from 'drizzle-orm';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { integrations, products, vendors } from '../db/schema';
import { createProductsListHandler } from '../routes/products';
import { createVendorsListHandler } from '../routes/vendors';
import { makeTestDb, type TestDb } from '../test/d1';
import { ascNullsFirst, blankLast, descNullsLast, textAsc, textDesc, textDir } from './collation';
import { resolveIntegrationOrderBy } from './sort';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';

/**
 * Page 1 of the live `/products?sort=name` list as reported, plus the three
 * lowercase-initial brands the byte order exiles past `Zoho`.
 */
const CATALOG = [
  'ADP Workforce Now',
  'AEC Integrations',
  'AEC Stack',
  'Access Coins Evo',
  'AccuLynx',
  'Acumatica',
  'Agave AI Analytics',
  'AkitaBox',
  'Amazon Redshift',
  'eSUB',
  'iSqFt',
  'openBIM',
  'Zoho',
];

/** What the reader should see: A→Z with case ignored. */
const EXPECTED = [...CATALOG].sort(compareText);

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const get = async (
  handler: ReturnType<typeof createProductsListHandler>,
  path: string,
  url: string,
): Promise<Response> =>
  buildAppWithHandler({ method: 'get', path, handler }).request(
    url,
    {},
    TEST_ENV,
    fakeExecutionContext(),
  );

/** Every integration, through the ORDER BY the pair page uses (`resolveIntegrationOrderBy`).
 *  The public list that used to witness it was retired by AECI-2394. */
function integrationsByName() {
  return t.db
    .select({ id: integrations.id, name: integrations.name })
    .from(integrations)
    .orderBy(...resolveIntegrationOrderBy('name'));
}

/** Order `names` through raw SQL with the given ORDER BY tail. */
async function orderThroughSql(
  table: string,
  orderBy: string,
  names: readonly string[],
): Promise<string[]> {
  await t.run(`CREATE TABLE ${table} (n TEXT)`);
  const insert = `INSERT INTO ${table} VALUES (?)`;
  for (const name of names) await t.run(insert, name);
  return (await t.all(`SELECT n FROM ${table} ORDER BY ${orderBy}`)).map(
    (r) => (r as { n: string }).n,
  );
}

// ---------------------------------------------------------------------------
// The primitive
// ---------------------------------------------------------------------------

describe('the lower() fold on Postgres (what textAsc sorts on)', () => {
  it('is what the default byte order is not: case-blind', async () => {
    const binary = await orderThroughSql('probe_binary', 'n', CATALOG);
    const nocase = await orderThroughSql('probe_nocase', 'lower(n)', CATALOG);

    // The defect, reproduced: a bare ORDER BY sorts ASCII by byte under either locale.
    expect(binary.slice(0, 4)).toEqual([
      'ADP Workforce Now',
      'AEC Integrations',
      'AEC Stack',
      'Access Coins Evo',
    ]);
    expect(binary.at(-1)).toBe('openBIM');

    expect(nocase).toEqual(EXPECTED);
  });

  it('agrees with `compareText`, so the SQL and in-memory paths cannot diverge', async () => {
    const mixed = [...CATALOG, 'e-Zone', 'eBuilder', '4D Sim', 'Sage 20', 'Sage 100'];
    const nocase = await orderThroughSql('probe_agreement', 'lower(n)', mixed);

    expect(nocase).toEqual([...mixed].sort(compareText));
  });
});

// ---------------------------------------------------------------------------
// The three public list endpoints
// ---------------------------------------------------------------------------

describe('GET /api/products?sort=name', () => {
  it('orders A→Z with case ignored (the reported defect)', async () => {
    for (const [i, name] of CATALOG.entries()) {
      await t.db
        .insert(products)
        .values({ id: u(i + 1), slug: slugOf(name), name, promotionStatus: 'promoted' });
    }

    const res = await get(
      createProductsListHandler(t.factory),
      '/api/products',
      '/api/products?sort=name&perPage=50',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ name: string }> };
    expect(body.data.map((p) => p.name)).toEqual(EXPECTED);
  });

  it('pages stably when two names differ only in case', async () => {
    // The fold calls these EQUAL, so the AECI-99 `id ASC` tiebreaker is the only
    // thing standing between this and a row that appears on both pages or neither.
    await t.db.insert(products).values([
      { id: u(2), slug: 'adp-lower', name: 'adp', promotionStatus: 'promoted' },
      { id: u(1), slug: 'adp-upper', name: 'ADP', promotionStatus: 'promoted' },
      { id: u(3), slug: 'bluebeam', name: 'Bluebeam', promotionStatus: 'promoted' },
    ]);

    const page = async (n: number) => {
      const res = await get(
        createProductsListHandler(t.factory),
        '/api/products',
        `/api/products?sort=name&perPage=1&page=${n}`,
      );
      const body = (await res.json()) as { data: Array<{ slug: string }> };
      return body.data.map((p) => p.slug);
    };

    // Lower id first within the tie, on every page, every time.
    expect(await page(1)).toEqual(['adp-upper']);
    expect(await page(2)).toEqual(['adp-lower']);
    expect(await page(3)).toEqual(['bluebeam']);
  });
});

describe('GET /api/vendors?sort=name', () => {
  it('orders `company_name` A→Z with case ignored', async () => {
    for (const [i, name] of CATALOG.entries()) {
      await t.db.insert(vendors).values({
        id: u(i + 1),
        slug: slugOf(name),
        companyName: name,
        promotionStatus: 'promoted',
      });
    }

    const res = await get(
      createVendorsListHandler(t.factory),
      '/api/vendors',
      '/api/vendors?sort=name&perPage=50',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ company_name: string }> };
    expect(body.data.map((v) => v.company_name)).toEqual(EXPECTED);
  });
});

describe('case-only name tie (AECI-1840)', () => {
  it('SQL orders the shared fixture by name case-blind, then id', async () => {
    await t.db.insert(products).values([
      { id: u(90), slug: 'source', name: 'Source', promotionStatus: 'promoted' },
      { id: u(91), slug: 'target', name: 'Target', promotionStatus: 'promoted' },
    ]);
    for (const row of CASE_TIE_ROWS) {
      await t.db.insert(integrations).values({
        id: row.id,
        name: row.name,
        sourceProductId: u(90),
        targetProductId: u(91),
        mechanismKind: 'api',
      });
    }
    const rows = await integrationsByName();
    expect(rows.map((r) => r.id)).toEqual([...CASE_TIE_EXPECTED_IDS]);
  });

  it('the in-memory comparator, with an id tiebreak, gives the order SQL returned above', () => {
    const memory = [...CASE_TIE_ROWS]
      .sort((a, b) => compareText(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => r.id);
    expect(memory).toEqual([...CASE_TIE_EXPECTED_IDS]);
  });
});

describe('resolveIntegrationOrderBy(name)', () => {
  const EDGES = ['ADP Sync', 'Access Bridge', 'eSUB Link', 'Zoho Push'];
  const EDGES_AZ = ['Access Bridge', 'ADP Sync', 'eSUB Link', 'Zoho Push'];

  it('orders A→Z with case ignored', async () => {
    await t.db.insert(products).values([
      { id: u(90), slug: 'source', name: 'Source', promotionStatus: 'promoted' },
      { id: u(91), slug: 'target', name: 'Target', promotionStatus: 'promoted' },
    ]);
    for (const [i, name] of EDGES.entries()) {
      await t.db.insert(integrations).values({
        id: u(i + 1),
        name,
        sourceProductId: u(90),
        targetProductId: u(91),
        mechanismKind: 'api',
      });
    }
    const rows = await integrationsByName();
    expect(rows.map((r) => r.name)).toEqual(EDGES_AZ);
  });
});

// ---------------------------------------------------------------------------
// NULL order (AECI-2610)
// ---------------------------------------------------------------------------

/** A probe table with one nullable text column. Created per test in `withProbe`. */
const probe = pgTable('null_order_probe', { id: text('id').primaryKey(), v: text('v') });

/** `v` per id: a NULL, an empty string, and two names whose case differs. */
const PROBE_ROWS = [
  { id: 'p1', v: 'beta' },
  { id: 'p2', v: null },
  { id: 'p3', v: 'Alpha' },
  { id: 'p4', v: '' },
] as const;

async function withProbe(): Promise<void> {
  await t.run('CREATE TABLE null_order_probe (id TEXT PRIMARY KEY, v TEXT)');
  for (const row of PROBE_ROWS) {
    await t.run('INSERT INTO null_order_probe (id, v) VALUES (?, ?)', row.id, row.v);
  }
}

/** The probe ids in the order `terms` return them, with `id ASC` as the tiebreaker. */
async function probeOrder(...terms: SQL[]): Promise<string[]> {
  const rows = await t.db
    .select({ id: probe.id })
    .from(probe)
    .orderBy(...terms, asc(probe.id));
  return rows.map((r) => r.id);
}

/** The probe ids ordered in memory by `compareText`, NULL first ascending and last
 *  descending (SQLite's default, which the helpers state), `id` as the tiebreaker. */
function memoryOrder(ascending: boolean): string[] {
  const nullRank = (v: string | null) => (v === null ? (ascending ? -1 : 1) : 0);
  return [...PROBE_ROWS]
    .sort(
      (a, b) =>
        nullRank(a.v) - nullRank(b.v) ||
        (a.v === null || b.v === null ? 0 : (ascending ? 1 : -1) * compareText(a.v, b.v)) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((r) => r.id);
}

describe('NULL order (AECI-2610): each helper states SQLite’s default', () => {
  beforeEach(withProbe);

  // Postgres's own default is the opposite of SQLite's: a bare asc puts the NULL last
  // and a bare desc puts it first. The helpers exist to override that.
  it('ascNullsFirst sorts the NULL first, where a bare asc on Postgres puts it last', async () => {
    const explicit = await probeOrder(ascNullsFirst(probe.v));
    expect(explicit).toEqual(['p2', 'p4', 'p3', 'p1']);
    expect(await probeOrder(asc(probe.v))).toEqual(['p4', 'p3', 'p1', 'p2']);
  });

  it('descNullsLast sorts the NULL last, where a bare desc on Postgres puts it first', async () => {
    const explicit = await probeOrder(descNullsLast(probe.v));
    expect(explicit).toEqual(['p1', 'p3', 'p4', 'p2']);
    expect(await probeOrder(desc(probe.v))).toEqual(['p2', 'p1', 'p3', 'p4']);
  });

  it('textAsc sorts the NULL first, then A to Z with case ignored', async () => {
    const explicit = await probeOrder(textAsc(probe.v));
    expect(explicit).toEqual(['p2', 'p4', 'p3', 'p1']);
    expect(explicit).toEqual(memoryOrder(true));
  });

  it('textDesc sorts the NULL last, after Z to A with case ignored', async () => {
    const explicit = await probeOrder(textDesc(probe.v));
    expect(explicit).toEqual(['p1', 'p3', 'p4', 'p2']);
    expect(explicit).toEqual(memoryOrder(false));
  });

  it('textDir follows textAsc and textDesc', async () => {
    expect(await probeOrder(textDir(probe.v, true))).toEqual(await probeOrder(textAsc(probe.v)));
    expect(await probeOrder(textDir(probe.v, false))).toEqual(await probeOrder(textDesc(probe.v)));
  });

  it('blankLast is never NULL, and puts the NULL and the empty name last both ways', async () => {
    const keys = await t.db
      .select({ id: probe.id, key: sql<boolean | null>`${blankLast(probe.v)}` })
      .from(probe);
    expect(keys.every((r) => r.key === false || r.key === true)).toBe(true);
    expect(await probeOrder(blankLast(probe.v), textAsc(probe.v))).toEqual([
      'p3',
      'p1',
      'p2',
      'p4',
    ]);
    expect(await probeOrder(blankLast(probe.v), textDesc(probe.v))).toEqual([
      'p1',
      'p3',
      'p4',
      'p2',
    ]);
  });
});
