/**
 * The per-product daily rollup (AECI-2262). The load-bearing test is PARITY: on the
 * same data, the rollup-backed read returns exactly what the raw `page_views` read it
 * replaced returns, for both populations, across every state the ledger can be in.
 *
 * The raw reference below is the pre-AECI-2262 `topViewedProducts` query, kept here
 * verbatim in shape: `productAttributedViews` over `created_at >= since` with the
 * population and `NOT_INTERNAL`, grouped, `HAVING count(*) >= floor`, ordered by
 * views descending and id ascending, limited. Its class population is the original
 * per-view `EXISTS` (AECI-1586), written out here on purpose: the reader's raw arms
 * use AECI-2379's day-driven form, so the oracle checks that form too.
 */
import { and, asc, count, desc, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  pageViewClassifications,
  pageViewProductDaily,
  pageViewProductDailyBuilds,
  pageViews,
  products,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { HUMAN, NOT_INTERNAL } from './page-view-predicates';
import {
  addDays,
  buildProductDailyDay,
  countProductViewsSince,
  planWindow,
  rankProductViews,
  rebuildRecentProductDaily,
  ROLLUP_DAY_PAUSE_MS,
  ROLLUP_REBUILD_DAYS,
  type ProductViewPopulation,
} from './page-view-product-daily';
import { productAttributedViews } from './product-attributed-views';
import { TRAFFIC_CLASSIFIER_VERSION, type TrafficClass } from './traffic-classifier';

/** Mid-afternoon, so both the 7- and 30-day windows open on a partial day. */
const NOW = new Date('2026-06-10T15:20:00.000Z');
const TODAY = '2026-06-10';
const YESTERDAY = '2026-06-09';
const DAY_MS = 86_400_000;
/** The nightly rebuild's pause, skipped so a spec does not wait a second per day. */
const NO_PAUSE = { sleep: async () => {} };

const HUMAN_POP: ProductViewPopulation = { kind: 'human' };
const POPULAR_POP: ProductViewPopulation = {
  kind: 'classes',
  classes: ['browser_with_human_evidence', 'unresolved'],
};

const PRODUCTS = ['p-a', 'p-b', 'p-c', 'p-d', 'p-e', 'p-f'];
const CLASSES: (TrafficClass | null)[] = [
  'browser_with_human_evidence',
  'unresolved',
  'suspected_automation',
  'identified_automation',
  null,
];

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

/** A small deterministic generator, so the fixture is varied but repeatable. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

/**
 * Forty days of views ending now: product pages, pair pages (one side unresolved on
 * some), bots, owner visits, operator sessions, admin paths, operator-pair retro-join
 * victims, classes at the current version, at an old version, and none. Views sit on
 * the window boundaries and in today.
 */
async function seedTraffic(seed = 7): Promise<void> {
  await t.db
    .insert(products)
    .values(PRODUCTS.map((id) => ({ id, slug: id, name: id.toUpperCase() })));
  const rand = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const start = NOW.getTime() - 40 * DAY_MS;

  const views: (typeof pageViews.$inferInsert)[] = [];
  for (let i = 0; i < 900; i += 1) {
    const at = new Date(start + Math.floor(rand() * 40 * DAY_MS)).toISOString();
    const shape = rand();
    const base = {
      createdAt: at,
      isBot: pick([null, false, false, false, true]),
      isOwnerVisit: pick([null, null, false, true]),
      isOperator: rand() < 0.04 ? true : pick([null, false]),
      userAgentHash: pick(['ua-1', 'ua-2', 'ua-3', 'ua-op', null]),
      cfAsn: pick([100, 200, 300, null]),
    };
    if (shape < 0.55) {
      views.push({ ...base, path: '/products/:slug', productId: pick(PRODUCTS) });
    } else if (shape < 0.85) {
      const a = pick(PRODUCTS);
      const b = rand() < 0.15 ? null : pick(PRODUCTS.filter((p) => p > a));
      views.push({
        ...base,
        path: '/products/:contextSlug/integrations/:otherSlug',
        pairProductAId: a,
        pairProductBId: b ?? null,
      });
    } else if (shape < 0.92) {
      views.push({ ...base, path: '/admin/traffic' });
    } else {
      views.push({ ...base, path: '/vendors/:slug' });
    }
  }
  // Exact boundaries: the 30- and 7-day starts, and the first instant of today.
  for (const at of [
    new Date(NOW.getTime() - 30 * DAY_MS).toISOString(),
    new Date(NOW.getTime() - 7 * DAY_MS).toISOString(),
    new Date(NOW.getTime() - 30 * DAY_MS - 1).toISOString(),
    `${TODAY}T00:00:00.000Z`,
  ]) {
    for (let k = 0; k < 4; k += 1) {
      views.push({ createdAt: at, path: '/products/:slug', productId: 'p-f', isBot: false });
    }
  }
  // An operator anchor on (ua-op, 300) 20 days ago: same-pair visitor rows within 30
  // days either side are internal by the retro-join.
  views.push({
    createdAt: new Date(NOW.getTime() - 20 * DAY_MS).toISOString(),
    path: '/products/:slug',
    productId: 'p-a',
    isOperator: true,
    userAgentHash: 'ua-op',
    cfAsn: 300,
  });
  for (let i = 0; i < views.length; i += 100) {
    await t.db.insert(pageViews).values(views.slice(i, i + 100));
  }

  const rows = await t.db
    .select({ id: pageViews.id, createdAt: pageViews.createdAt })
    .from(pageViews);
  const classifications: (typeof pageViewClassifications.$inferInsert)[] = [];
  for (const row of rows) {
    const day = row.createdAt.slice(0, 10);
    const cls = pick(CLASSES);
    if (cls === null) continue;
    const version = rand() < 0.15 ? 'tc-old' : TRAFFIC_CLASSIFIER_VERSION;
    classifications.push({
      pageViewId: row.id,
      class: cls,
      reasonCodes: ['no_corroboration'],
      classifierVersion: version,
      evaluatedAt: NOW.toISOString(),
      evidenceFrom: `${day}T00:00:00.000Z`,
      evidenceTo: `${day}T00:00:00.000Z`,
      viewDay: day,
    });
  }
  for (let i = 0; i < classifications.length; i += 100) {
    await t.db.insert(pageViewClassifications).values(classifications.slice(i, i + 100));
  }
}

/** The population as the raw readers first wrote it: `HUMAN`, or a per-view `EXISTS`. */
function oraclePopulation(population: ProductViewPopulation): SQL {
  if (population.kind === 'human') return HUMAN as SQL;
  return sql`exists (
    select 1 from ${pageViewClassifications} as pvc
     where pvc.page_view_id = ${pageViews.id}
       and pvc.classifier_version = ${TRAFFIC_CLASSIFIER_VERSION}
       and pvc.class in (${sql.join(
         population.classes.map((c) => sql`${c}`),
         sql`, `,
       )})
  )`;
}

/** The raw per-product counts, exactly as the readers computed them before AECI-2262. */
async function rawCounts(since: string, population: ProductViewPopulation) {
  const av = productAttributedViews(
    t.db,
    and(gte(pageViews.createdAt, since), oraclePopulation(population), NOT_INTERNAL),
  );
  const rows = await t.db
    .with(av.cte)
    .select({ productId: av.productId, n: count() })
    .from(av.views)
    .groupBy(av.productId);
  return new Map(rows.map((r) => [r.productId, r.n]));
}

/** The raw ranked query, verbatim in shape from the old `topViewedProducts`. */
async function rawRanking(
  since: string,
  population: ProductViewPopulation,
  floor: number,
  limit: number,
) {
  const av = productAttributedViews(
    t.db,
    and(gte(pageViews.createdAt, since), oraclePopulation(population), NOT_INTERNAL),
  );
  const rows = await t.db
    .with(av.cte)
    .select({ productId: av.productId, n: count() })
    .from(av.views)
    .groupBy(av.productId)
    .having(sql`count(*) >= ${floor}`)
    .orderBy(desc(count()), asc(av.productId))
    .limit(limit);
  return rows.map((r) => r.productId);
}

const sinceDays = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();

const CASES: [string, string, ProductViewPopulation][] = [
  ['trending, 7 days', sinceDays(7), HUMAN_POP],
  ['popular, 30 days', sinceDays(30), POPULAR_POP],
  ['human, 30 days', sinceDays(30), HUMAN_POP],
  ['popular, 7 days', sinceDays(7), POPULAR_POP],
  ['human, from a midnight', '2026-05-20T00:00:00.000Z', HUMAN_POP],
  ['popular, from a midnight', '2026-05-20T00:00:00.000Z', POPULAR_POP],
  ['popular, today only', `${TODAY}T09:00:00.000Z`, POPULAR_POP],
];

async function expectParity(): Promise<void> {
  for (const [label, since, population] of CASES) {
    const got = await countProductViewsSince(t.db, since, NOW, population);
    const want = await rawCounts(since, population);
    expect(Object.fromEntries([...got].sort()), label).toEqual(
      Object.fromEntries([...want].sort()),
    );
    for (const floor of [1, 3, 8]) {
      expect(rankProductViews(got, floor, 5), `${label} floor ${floor}`).toEqual(
        await rawRanking(since, population, floor, 5),
      );
    }
  }
}

describe('parity with the raw read (AECI-2262)', () => {
  it('fixture is non-trivial: both populations rank several products', async () => {
    await seedTraffic();
    expect((await rawCounts(sinceDays(30), POPULAR_POP)).size).toBeGreaterThanOrEqual(4);
    expect((await rawCounts(sinceDays(7), HUMAN_POP)).size).toBeGreaterThanOrEqual(4);
  });

  it('with no day built, the read is all raw and identical', async () => {
    await seedTraffic();
    await expectParity();
  });

  it('with every closed day built, the read is identical', async () => {
    await seedTraffic();
    await rebuildRecentProductDaily(t.db, YESTERDAY, NOW, 45, NO_PAUSE);
    expect(await t.db.select().from(pageViewProductDaily)).not.toHaveLength(0);
    await expectParity();
  });

  it('with gaps in the ledger, the missing days are read raw and the total is identical', async () => {
    await seedTraffic(11);
    await rebuildRecentProductDaily(t.db, YESTERDAY, NOW, 45, NO_PAUSE);
    for (const day of ['2026-05-14', '2026-05-15', '2026-06-05', YESTERDAY]) {
      await t.db.delete(pageViewProductDaily).where(eq(pageViewProductDaily.day, day));
      await t.db.delete(pageViewProductDailyBuilds).where(eq(pageViewProductDailyBuilds.day, day));
    }
    await expectParity();
  });

  it('a day built at another classifier version serves the human read, never the class read', async () => {
    await seedTraffic(23);
    await rebuildRecentProductDaily(t.db, YESTERDAY, NOW, 45, NO_PAUSE);
    // Simulate a version bump: these days were built before it, so their stored
    // classes are stale. Poison the class cells of their non-human rows: the human
    // read never sees them, and the class read must not either.
    let poisoned = 0;
    for (const day of ['2026-05-25', '2026-05-26', '2026-06-08']) {
      await t.db
        .update(pageViewProductDailyBuilds)
        .set({ classifierVersion: 'tc-old' })
        .where(eq(pageViewProductDailyBuilds.day, day));
      const hit = await t.db
        .update(pageViewProductDaily)
        .set({ views: sql`${pageViewProductDaily.views} + 1000` })
        .where(
          and(
            eq(pageViewProductDaily.day, day),
            eq(pageViewProductDaily.human, 0),
            inArray(pageViewProductDaily.trafficClass, [
              'browser_with_human_evidence',
              'unresolved',
            ]),
          ),
        )
        .returning({ day: pageViewProductDaily.day });
      poisoned += hit.length;
    }
    expect(poisoned).toBeGreaterThan(0);
    await expectParity();
  });

  it('a retraction detaches the raw rows and cascades the rollup, and parity holds', async () => {
    await seedTraffic(5);
    await rebuildRecentProductDaily(t.db, YESTERDAY, NOW, 45, NO_PAUSE);
    await t.db.update(pageViews).set({ productId: null }).where(eq(pageViews.productId, 'p-b'));
    await t.db
      .update(pageViews)
      .set({ pairProductAId: null })
      .where(eq(pageViews.pairProductAId, 'p-b'));
    await t.db
      .update(pageViews)
      .set({ pairProductBId: null })
      .where(eq(pageViews.pairProductBId, 'p-b'));
    await t.db.delete(products).where(eq(products.id, 'p-b'));
    expect(
      await t.db
        .select()
        .from(pageViewProductDaily)
        .where(eq(pageViewProductDaily.productId, 'p-b')),
    ).toHaveLength(0);
    await expectParity();
  });

  it('a late row or a new operator anchor reaches the rollup at the next rebuild', async () => {
    await seedTraffic(3);
    await rebuildRecentProductDaily(t.db, YESTERDAY, NOW, 45, NO_PAUSE);
    // A late row lands for a closed day, and an operator row turns earlier visitor
    // rows on (ua-1, 100) internal.
    await t.db.insert(pageViews).values([
      { createdAt: '2026-06-01T10:00:00.000Z', path: '/x', productId: 'p-c', isBot: false },
      {
        createdAt: '2026-06-02T10:00:00.000Z',
        path: '/x',
        productId: 'p-d',
        isOperator: true,
        userAgentHash: 'ua-1',
        cfAsn: 100,
      },
    ]);
    const stale = await countProductViewsSince(t.db, sinceDays(30), NOW, HUMAN_POP);
    expect(stale).not.toEqual(await rawCounts(sinceDays(30), HUMAN_POP));

    await rebuildRecentProductDaily(t.db, YESTERDAY, NOW, ROLLUP_REBUILD_DAYS, NO_PAUSE);
    await expectParity();
  });
});

describe('buildProductDailyDay', () => {
  it('refuses today and later, and a malformed day', async () => {
    await expect(buildProductDailyDay(t.db, TODAY, NOW)).rejects.toThrow(RangeError);
    await expect(buildProductDailyDay(t.db, '2026-06-11', NOW)).rejects.toThrow(RangeError);
    await expect(buildProductDailyDay(t.db, '2026-6-1', NOW)).rejects.toThrow(RangeError);
  });

  it('is idempotent: a second build of a day replaces it', async () => {
    await seedTraffic();
    await buildProductDailyDay(t.db, '2026-06-01', NOW);
    const first = await t.db
      .select()
      .from(pageViewProductDaily)
      .orderBy(asc(pageViewProductDaily.productId));
    await buildProductDailyDay(t.db, '2026-06-01', NOW);
    const second = await t.db
      .select()
      .from(pageViewProductDaily)
      .orderBy(asc(pageViewProductDaily.productId));
    expect(second).toEqual(first);
    expect(first.every((r) => r.day === '2026-06-01')).toBe(true);
  });

  it('stores no internal row and fans a pair view out to both endpoints', async () => {
    await t.db.insert(products).values([
      { id: 'p-a', slug: 'p-a', name: 'A' },
      { id: 'p-b', slug: 'p-b', name: 'B' },
    ]);
    await t.db.insert(pageViews).values([
      {
        createdAt: '2026-06-01T10:00:00.000Z',
        path: '/products/:contextSlug/integrations/:otherSlug',
        pairProductAId: 'p-a',
        pairProductBId: 'p-b',
        isBot: false,
      },
      { createdAt: '2026-06-01T11:00:00.000Z', path: '/x', productId: 'p-a', isOperator: true },
      { createdAt: '2026-06-01T12:00:00.000Z', path: '/x', productId: 'p-a', isBot: true },
    ]);
    await buildProductDailyDay(t.db, '2026-06-01', NOW);
    const rows = await t.db
      .select({
        productId: pageViewProductDaily.productId,
        human: pageViewProductDaily.human,
        trafficClass: pageViewProductDaily.trafficClass,
        views: pageViewProductDaily.views,
      })
      .from(pageViewProductDaily)
      .orderBy(asc(pageViewProductDaily.productId), asc(pageViewProductDaily.human));
    expect(rows).toEqual([
      { productId: 'p-a', human: 0, trafficClass: 'unclassified', views: 1 },
      { productId: 'p-a', human: 1, trafficClass: 'unclassified', views: 1 },
      { productId: 'p-b', human: 1, trafficClass: 'unclassified', views: 1 },
    ]);
    const [build] = await t.db.select().from(pageViewProductDailyBuilds);
    expect(build).toMatchObject({
      day: '2026-06-01',
      classifierVersion: TRAFFIC_CLASSIFIER_VERSION,
    });
  });

  it('the nightly rebuild covers ROLLUP_REBUILD_DAYS days ending the given day', async () => {
    const result = await rebuildRecentProductDaily(
      t.db,
      YESTERDAY,
      NOW,
      ROLLUP_REBUILD_DAYS,
      NO_PAUSE,
    );
    expect(result).toEqual({
      from: addDays(YESTERDAY, -(ROLLUP_REBUILD_DAYS - 1)),
      through: YESTERDAY,
      days: ROLLUP_REBUILD_DAYS,
    });
    const builds = await t.db
      .select({ day: pageViewProductDailyBuilds.day })
      .from(pageViewProductDailyBuilds);
    expect(builds).toHaveLength(ROLLUP_REBUILD_DAYS);
  });

  it('pauses before every day of the nightly rebuild, the first included (AECI-2582)', async () => {
    const events: string[] = [];
    const sleep = vi.fn(async (ms: number) => {
      const built = await t.db
        .select({ day: pageViewProductDailyBuilds.day })
        .from(pageViewProductDailyBuilds);
      events.push(`sleep ${ms} after ${built.length}`);
    });
    await rebuildRecentProductDaily(t.db, YESTERDAY, NOW, 3, { sleep });
    expect(events).toEqual([
      `sleep ${ROLLUP_DAY_PAUSE_MS} after 0`,
      `sleep ${ROLLUP_DAY_PAUSE_MS} after 1`,
      `sleep ${ROLLUP_DAY_PAUSE_MS} after 2`,
    ]);
    expect(ROLLUP_DAY_PAUSE_MS).toBe(1_000);
  });
});

describe('planWindow', () => {
  const covered = new Set(['2026-06-07', '2026-06-08', '2026-06-09']);

  it('reads the partial first day and today raw, and covered days from the rollup', () => {
    expect(planWindow('2026-06-06T15:20:00.000Z', NOW, covered)).toEqual({
      raw: [
        { start: '2026-06-06T15:20:00.000Z', end: '2026-06-07T00:00:00.000Z' },
        { start: '2026-06-10T00:00:00.000Z', end: null },
      ],
      rollupDays: ['2026-06-07', '2026-06-08', '2026-06-09'],
    });
  });

  it('merges an uncovered day into the neighbouring raw segment', () => {
    expect(planWindow('2026-06-05T15:20:00.000Z', NOW, covered)).toEqual({
      raw: [
        { start: '2026-06-05T15:20:00.000Z', end: '2026-06-07T00:00:00.000Z' },
        { start: '2026-06-10T00:00:00.000Z', end: null },
      ],
      rollupDays: ['2026-06-07', '2026-06-08', '2026-06-09'],
    });
    expect(
      planWindow('2026-06-07T00:00:00.000Z', NOW, new Set(['2026-06-07', '2026-06-09'])),
    ).toEqual({
      raw: [
        { start: '2026-06-08T00:00:00.000Z', end: '2026-06-09T00:00:00.000Z' },
        { start: '2026-06-10T00:00:00.000Z', end: null },
      ],
      rollupDays: ['2026-06-07', '2026-06-09'],
    });
  });

  it('a window inside today is one open raw segment', () => {
    expect(planWindow('2026-06-10T01:00:00.000Z', NOW, covered)).toEqual({
      raw: [{ start: '2026-06-10T01:00:00.000Z', end: null }],
      rollupDays: [],
    });
  });
});
