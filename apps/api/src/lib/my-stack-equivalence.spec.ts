/**
 * AECI-2659 changed how the My stack reads work, not what they answer. Before it, the
 * filter was one WHERE clause that ran the whole match in SQL. Now the match set is
 * worked out in the Worker from a few cheap edge reads. This spec generates small, messy
 * catalogs and stacks (retired, vetoed and hidden ends, products in several groups,
 * ungrouped products, groups with nothing listed, tied names, dates and match counts, owner answers and
 * corrections) and checks both give the same answer for each read.
 *
 * The old form is `test/my-stack-matches-before.ts`.
 */

import {
  ProductFacetsQuerySchema,
  ProductsListQuerySchema,
  type ProductsListResponse,
  type StackGroupMatch,
} from '@aeci/shared';
import { describe, expect, it } from 'vitest';

import { readProductFacets } from '../routes/product-facets';
import { readProductsPage } from '../routes/products';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  categorySlug,
  OTHER_GROUP,
  productId,
  seedCatalog,
  seededRandom,
  seedStack,
  STACK_OWNER,
  testId,
} from '../test/my-stack-catalog';
import * as before from '../test/my-stack-matches-before';
import {
  readStackMatches,
  readStackMatchSet,
  readStackProductsByMatches,
  stackMatchWhere,
  type StackMatchSet,
  type StackScope,
} from './my-stack-matches';

const SEEDS = Array.from({ length: 12 }, (_, i) => i + 1);
const PRODUCTS = 40;
const GROUPS = 5;

/** One generated catalog and stack, and a generator to draw scopes and filters from. */
async function world(seed: number) {
  const random = seededRandom(seed);
  const int = (max: number) => Math.floor(random() * max);
  const t = await makeTestDb();
  await seedCatalog(
    t,
    {
      products: PRODUCTS,
      hidden: int(5),
      integrations: 10 + int(70),
      pairs: int(50),
      hubs: 1 + random() * 1.5,
      retired: 0.15,
      vetoed: 0.1,
      claims: 150,
      answered: 0.25,
      ties: true,
    },
    random,
  );
  const picks = Array.from({ length: 25 }, () => int(PRODUCTS));
  // A quarter of the items sit in no group. Group 4 holds product 0 alone, which most
  // seeds hide: a group with a saved product and no listed one.
  const groups = picks.map(() => (int(4) === 0 ? null : int(GROUPS - 1)));
  picks[0] = 0;
  groups[0] = GROUPS - 1;
  const { groupIds } = await seedStack(t, {
    items: 4 + int(20),
    groups: GROUPS,
    pick: (i) => picks[i]!,
    groupOf: (i) => groups[i]!,
  });
  const scopes: StackScope[] = [{ match: 'any' }, { match: 'all' }];
  for (let i = 0; i < 6; i++) {
    const some = groupIds.filter(() => random() < 0.5);
    if (some.length === 0) some.push(groupIds[int(GROUPS)]!);
    for (const match of ['any', 'all'] satisfies StackGroupMatch[]) {
      scopes.push({ groupIds: some, match });
    }
  }
  return { t, scopes };
}

async function narrowBefore(t: TestDb, scope: StackScope) {
  const withListed =
    scope.groupIds === undefined
      ? []
      : (await before.readStackScopeGroups(t.db, STACK_OWNER, scope.groupIds)).withListed;
  return before.stackScopeWhere(t.db, STACK_OWNER, scope, withListed);
}

async function matchSet(t: TestDb, scope: StackScope): Promise<StackMatchSet> {
  const matched = await readStackMatchSet(t.db, STACK_OWNER, scope);
  expect(matched).not.toBeNull();
  return matched!;
}

const FILTERS = [
  {},
  { category: categorySlug(1) },
  { search: 'TOOL 1' },
  { audience: 'term-1-0,term-1-1,term-1-2,term-1-3,term-1-4,term-1-5', phase: 'term-2-1' },
];

const SORTS = ['created', 'name', 'name_prefix', 'rating', 'reviews', 'updated'];

/** Every page of a list, one page past the end included. */
async function pages(
  read: (page: string) => Promise<ProductsListResponse>,
): Promise<ProductsListResponse[]> {
  const out: ProductsListResponse[] = [];
  for (let page = 1; ; page++) {
    const body = await read(String(page));
    out.push(body);
    if (body.data.length === 0) return out;
  }
}

describe('My stack reads answer as they did before AECI-2659', () => {
  it.each(SEEDS)(
    'list, "most matches" and facets, every scope and page (seed %i)',
    async (seed) => {
      const { t, scopes } = await world(seed);
      for (const [i, scope] of scopes.entries()) {
        const narrow = await narrowBefore(t, scope);
        const matched = await matchSet(t, scope);
        const filter = FILTERS[i % FILTERS.length]!;
        for (const sort of [SORTS[i % SORTS.length]!, SORTS[(i + 2) % SORTS.length]!]) {
          const query = (page: string) =>
            ProductsListQuerySchema.parse({ ...filter, sort, page, perPage: '7' });
          const now = await pages((p) =>
            readProductsPage(t.db, query(p), stackMatchWhere(matched)),
          );
          expect(now).toEqual(await pages((p) => before.listBefore(t.db, query(p), narrow)));
        }
        const query = (page: string) =>
          ProductsListQuerySchema.parse({ ...filter, page, perPage: '7' });
        const byMatches = await pages((p) => readStackProductsByMatches(t.db, query(p), matched));
        expect(byMatches).toEqual(
          await pages((p) =>
            before.readStackProductsByMatches(t.db, STACK_OWNER, query(p), scope, narrow),
          ),
        );
        // The pages hold every match once: a tie never drops or repeats a row.
        const ids = byMatches.flatMap((body) => body.data.map((p) => p.id));
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toHaveLength(byMatches[0]!.total);

        const facets = await readProductFacets(
          t.db,
          ProductFacetsQuerySchema.parse(filter),
          stackMatchWhere(matched),
        );
        const counts = (terms: ReadonlyArray<{ id: string; product_count: number }>) =>
          Object.fromEntries(
            terms.filter((x) => x.product_count > 0).map((x) => [x.id, x.product_count]),
          );
        expect({
          categories: counts(facets.categories),
          audiences: counts(facets.audiences),
          phases: counts(facets.phases),
          trades: counts(facets.trades),
        }).toEqual(
          await before.facetCountsBefore(t.db, ProductFacetsQuerySchema.parse(filter), narrow),
        );
      }
      t.dispose();
    },
  );

  it.each(SEEDS)('the matches on a page, with their agreement states (seed %i)', async (seed) => {
    const { t } = await world(seed);
    // Every product, hidden ones and an unknown id too, in no useful order.
    const ids = [...Array.from({ length: PRODUCTS }, (_, i) => productId(PRODUCTS - 1 - i)), 'no'];
    for (const page of [ids, ids.slice(0, 5), ['no']]) {
      expect(await readStackMatches(t.db, STACK_OWNER, page)).toEqual(
        await before.readStackMatches(t.db, STACK_OWNER, page),
      );
    }
    t.dispose();
  });

  it('the seeds reach every agreement state and both "any" and "all"', async () => {
    const states = new Set<string>();
    let narrower = 0;
    for (const seed of SEEDS) {
      const { t, scopes } = await world(seed);
      const page = Array.from({ length: PRODUCTS }, (_, i) => productId(i));
      const { data } = await readStackMatches(t.db, STACK_OWNER, page);
      for (const row of data) for (const m of row.matches) states.add(String(m.agreement));
      for (const scope of scopes.filter((s) => s.match === 'all' && s.groupIds)) {
        const all = await matchSet(t, scope);
        const any = await matchSet(t, { ...scope, match: 'any' });
        if (all.size > 0 && all.size < any.size) narrower++;
      }
      t.dispose();
    }
    expect([...states].sort()).toEqual([
      'confirmed',
      'conflict',
      'null',
      'owner_confirmed',
      'single_source',
      'unverified',
    ]);
    expect(narrower).toBeGreaterThan(5);
  });
});

describe('group access', () => {
  it("another account's group answers exactly as a missing one, alone or beside the caller's", async () => {
    const { t, scopes } = await world(3);
    const mine = scopes.find((s) => s.groupIds)!.groupIds!;
    const missing = testId(999_999);
    for (const match of ['any', 'all'] satisfies StackGroupMatch[]) {
      for (const own of [[], mine]) {
        for (const id of [OTHER_GROUP, missing]) {
          const scope = { groupIds: [...own, id], match };
          expect(await readStackMatchSet(t.db, STACK_OWNER, scope)).toBeNull();
        }
      }
      expect(await readStackMatchSet(t.db, STACK_OWNER, { groupIds: mine, match })).not.toBeNull();
    }
    t.dispose();
  });
});
