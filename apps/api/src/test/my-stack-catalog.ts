/**
 * Generated catalogs and stacks for the My stack match specs (AECI-2659). Seeded, so a
 * run is repeatable. Two users:
 *
 * - `lib/my-stack-read-cost.spec.ts` seeds one the size of production and measures it.
 * - `lib/my-stack-equivalence.spec.ts` seeds many small, messy ones and compares the
 *   answers with those of the implementation before AECI-2659.
 */

import type { SQLiteTable } from 'drizzle-orm/sqlite-core';

import {
  attestations,
  claimAeciCorrections,
  claimOwnerAnswers,
  claims,
  connectorEvidencedPairs,
  integrations,
  productAudiences,
  productCategories,
  productPhases,
  products,
  productTrades,
  productVendors,
  profiles,
  stackGroups,
  stackItems,
  taxonomyAudiences,
  taxonomyCategories,
  taxonomyDataObjects,
  taxonomyPhases,
  taxonomyTrades,
  vendors,
} from '../db/schema';
import type { TestDb } from './d1';

/** A test id. `n` stays under twelve digits. */
export const testId = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The account that owns the stack, and another one. */
export const STACK_OWNER = testId(990_000);
export const OTHER_OWNER = testId(990_001);
/** A group of {@link OTHER_OWNER}, holding saved products of its own. */
export const OTHER_GROUP = testId(390_000);

export type Random = () => number;

/** A small linear congruential generator: the same seed gives the same catalog. */
export function seededRandom(seed: number): Random {
  let state = seed;
  return () => (state = (state * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
}

export interface CatalogShape {
  readonly products: number;
  /** How many products are hidden. They come first, so `hubs` makes them popular. */
  readonly hidden: number;
  readonly integrations: number;
  readonly pairs: number;
  /**
   * 1 spreads the edges evenly. Above 1 piles them on the low-numbered products, the
   * way a real catalog piles them on a few large platforms.
   */
  readonly hubs: number;
  /** The share of edges that are retired, and the share that are vetoed. */
  readonly retired: number;
  readonly vetoed: number;
  readonly claims: number;
  /**
   * The share of claims with an answer from the edge's owner, and the share AECi
   * corrected. Above 0, half the connectors are Sync Services and half the edges are
   * claimed, so some answers count and some do not.
   */
  readonly answered: number;
  /** Few distinct names and dates, so every sort has ties to break. */
  readonly ties: boolean;
}

/** Production's size when AECI-2564 measured these reads (December 2026). */
export const PRODUCTION_SIZE: CatalogShape = {
  products: 527,
  hidden: 6,
  integrations: 2_233,
  pairs: 1_560,
  hubs: 1,
  retired: 0,
  vetoed: 0,
  claims: 1_872,
  answered: 0,
  ties: false,
};

/** Terms per dimension, and the average number a product carries. */
const DIMENSIONS = [
  { terms: taxonomyCategories, count: 34, perProduct: 2 },
  { terms: taxonomyAudiences, count: 36, perProduct: 4 },
  { terms: taxonomyPhases, count: 5, perProduct: 2.5 },
  { terms: taxonomyTrades, count: 34, perProduct: 0.3 },
] as const;

const HIDDEN_AT = '2026-12-01T00:00:00.000Z';

export const productId = (index: number): string => testId(index + 1);
export const categorySlug = (index: number): string => `term-0-${index}`;

async function insertAll<T extends SQLiteTable>(
  t: TestDb,
  table: T,
  rows: ReadonlyArray<T['$inferInsert']>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += 200) {
    await t.db.insert(table).values(rows.slice(i, i + 200) as T['$inferInsert'][]);
  }
}

export async function seedCatalog(t: TestDb, shape: CatalogShape, random: Random): Promise<void> {
  const int = (max: number) => Math.floor(random() * max);
  const endpoint = () => Math.floor(shape.products * random() ** shape.hubs);

  await insertAll(
    t,
    products,
    Array.from({ length: shape.products }, (_, i) => ({
      id: productId(i),
      // Mixed case, because the sort folds it.
      name: shape.ties
        ? `${int(2) ? 'Tool' : 'tool'} ${int(6)}`
        : `Product ${String(i).padStart(4, '0')}`,
      slug: `product-${i}`,
      promotionStatus: 'promoted' as const,
      productRole: i % 9 === 0 ? ('connector' as const) : ('application' as const),
      connectorKind:
        i % 9 !== 0
          ? null
          : shape.answered > 0 && i % 2 === 0
            ? ('sync_service' as const)
            : ('integration_platform' as const),
      hiddenAt: i < shape.hidden ? HIDDEN_AT : null,
      reviewCount: int(shape.ties ? 3 : 12),
      createdAt: `2026-0${1 + int(shape.ties ? 2 : 9)}-01T00:00:00.000Z`,
    })),
  );

  const vendorCount = Math.ceil(shape.products * 0.68);
  await insertAll(
    t,
    vendors,
    Array.from({ length: vendorCount }, (_, i) => ({
      id: testId(20_000 + i),
      slug: `vendor-${i}`,
      companyName: `Vendor ${i}`,
    })),
  );
  await insertAll(
    t,
    productVendors,
    Array.from({ length: shape.products }, (_, i) => ({
      productId: productId(i),
      vendorId: testId(20_000 + (i % vendorCount)),
    })),
  );

  for (const [d, { terms, count, perProduct }] of DIMENSIONS.entries()) {
    const termId = (i: number) => testId(30_000 + d * 1_000 + i);
    await insertAll(
      t,
      terms,
      Array.from({ length: count }, (_, i) => ({
        id: termId(i),
        slug: `term-${d}-${i}`,
        name: `Term ${d} ${i}`,
        description: `About term ${d} ${i}`,
        displayOrder: i,
      })),
    );
    const links: Array<{ product: string; term: string }> = [];
    for (let p = 0; p < shape.products; p++) {
      for (let i = 0; i < count; i++) {
        if (random() < perProduct / count) links.push({ product: productId(p), term: termId(i) });
      }
    }
    if (d === 0) {
      await insertAll(
        t,
        productCategories,
        links.map((l) => ({ productId: l.product, categoryId: l.term })),
      );
    } else if (d === 1) {
      await insertAll(
        t,
        productAudiences,
        links.map((l) => ({ productId: l.product, audienceId: l.term })),
      );
    } else if (d === 2) {
      await insertAll(
        t,
        productPhases,
        links.map((l) => ({ productId: l.product, phaseId: l.term })),
      );
    } else {
      await insertAll(
        t,
        productTrades,
        links.map((l) => ({ productId: l.product, tradeId: l.term })),
      );
    }
  }

  /** An edge's owner, for the owner-answer rule. */
  const owned = () =>
    shape.answered > 0
      ? { builtByVendorId: testId(20_000), claimedAt: random() < 0.5 ? HIDDEN_AT : null }
      : {};
  const ended = () => {
    const r = random();
    return {
      retiredAt: r < shape.retired ? HIDDEN_AT : null,
      vetoedAt: r >= shape.retired && r < shape.retired + shape.vetoed ? HIDDEN_AT : null,
    };
  };
  const seen = new Set<string>();
  const edges: (typeof integrations.$inferInsert)[] = [];
  while (edges.length < shape.integrations) {
    const a = endpoint();
    const b = endpoint();
    if (a === b) continue;
    // Connectors are every ninth product, so some edges are a Sync Service's.
    const powered = random() < 0.1 ? Math.floor(endpoint() / 9) * 9 : null;
    edges.push({
      id: testId(100_000 + edges.length),
      sourceProductId: productId(a),
      targetProductId: productId(b),
      poweredByProductId:
        powered === a || powered === b || powered === null ? null : productId(powered),
      ...owned(),
      ...ended(),
    });
  }
  await insertAll(t, integrations, edges);

  const pairs: (typeof connectorEvidencedPairs.$inferInsert)[] = [];
  while (pairs.length < shape.pairs) {
    const [a, b] = [endpoint(), endpoint()].sort((x, y) => x - y) as [number, number];
    const connector = Math.floor(endpoint() / 9) * 9;
    if (a === b || connector === a || connector === b) continue;
    const key = `${a}-${b}-${connector}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({
      id: testId(200_000 + pairs.length),
      connectorProductId: productId(connector),
      productAId: productId(a),
      productBId: productId(b),
      ...owned(),
      ...ended(),
    });
  }
  await insertAll(t, connectorEvidencedPairs, pairs);

  await insertAll(
    t,
    taxonomyDataObjects,
    Array.from({ length: 5 }, (_, i) => ({
      id: testId(40_000 + i),
      slug: `object-${i}`,
      name: `Object ${i}`,
    })),
  );
  // One claim per edge first, then a second on each: a data object is unique per edge.
  const all = edges.length + pairs.length;
  const claimRows = Array.from({ length: Math.min(shape.claims, all * 5) }, (_, i) => {
    const edge = i % all;
    return {
      id: testId(500_000 + i),
      integrationId: edge < edges.length ? edges[edge]!.id! : null,
      connectorEvidencedPairId: edge < edges.length ? null : pairs[edge - edges.length]!.id!,
      dataObjectId: testId(40_000 + (Math.floor(i / all) % 5)),
      direction: 'a_to_b' as const,
      origin: shape.answered > 0 && random() < 0.3 ? ('vendor' as const) : ('aeci' as const),
    };
  });
  await insertAll(t, claims, claimRows);
  const sources = ['aeci', 'vendor_a', 'vendor_b'] as const;
  await insertAll(
    t,
    attestations,
    claimRows
      .flatMap((claim) =>
        // Production holds about one per claim. The messy catalogs hold up to three, so
        // the two vendors of an edge can agree and disagree.
        shape.answered > 0
          ? sources.filter(() => random() < 0.6).map((source) => ({ claim, source }))
          : [{ claim, source: sources[int(3)]! }],
      )
      .map(({ claim, source }, i) => ({
        id: testId(600_000 + i),
        claimId: claim.id,
        source,
        attestedByVendorId:
          source === 'aeci' ? null : testId(source === 'vendor_a' ? 20_001 : 20_002),
        asserted: random() < 0.8,
        retractedAt: random() < shape.answered ? HIDDEN_AT : null,
      })),
  );
  await insertAll(
    t,
    claimOwnerAnswers,
    claimRows
      .filter(() => random() < shape.answered)
      .map((claim, i) => ({
        id: testId(700_000 + i),
        claimId: claim.id,
        // Now and then a past owner's answer, which does not count.
        vendorId: testId(20_000 + (int(4) === 0 ? 1 : 0)),
        asserted: random() < 0.5,
      })),
  );
  await insertAll(
    t,
    claimAeciCorrections,
    claimRows
      .filter(() => random() < shape.answered)
      .map((claim, i) => ({
        id: testId(800_000 + i),
        claimId: claim.id,
        reason: 'Wrong',
        sourceUrl: 'https://example.com',
        retractedAt: int(3) === 0 ? HIDDEN_AT : null,
      })),
  );
}

export interface StackShape {
  readonly items: number;
  readonly groups: number;
  /** The product index of the i-th saved item. */
  readonly pick: (i: number) => number;
  /** The group index of the i-th item, or null for ungrouped. The default is round robin. */
  readonly groupOf?: (i: number) => number | null;
}

/** Seed {@link STACK_OWNER}'s stack, and a small one for {@link OTHER_OWNER}. */
export async function seedStack(t: TestDb, shape: StackShape): Promise<{ groupIds: string[] }> {
  await t.db.insert(profiles).values([{ id: STACK_OWNER }, { id: OTHER_OWNER }]);
  const groupIds = Array.from({ length: shape.groups }, (_, i) => testId(300_000 + i));
  await insertAll(t, stackGroups, [
    ...groupIds.map((id, i) => ({ id, profileId: STACK_OWNER, label: `Group ${i}`, position: i })),
    { id: OTHER_GROUP, profileId: OTHER_OWNER, label: 'Theirs', position: 0 },
  ]);
  const groupOf = shape.groupOf ?? ((i: number) => i % shape.groups);
  const items = new Map<string, typeof stackItems.$inferInsert>();
  for (let i = 0; i < shape.items; i++) {
    const group = groupOf(i);
    const product = shape.pick(i);
    items.set(`${group}-${product}`, {
      id: testId(400_000 + i),
      profileId: STACK_OWNER,
      productId: productId(product),
      groupId: group === null ? null : groupIds[group]!,
    });
  }
  for (let i = 0; i < 5; i++) {
    items.set(`other-${i}`, {
      id: testId(450_000 + i),
      profileId: OTHER_OWNER,
      productId: productId(i),
      groupId: OTHER_GROUP,
    });
  }
  await insertAll(t, stackItems, [...items.values()]);
  return { groupIds };
}
