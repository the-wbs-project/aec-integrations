import type {
  CrawlGroup,
  FloorMode,
  CountedCell,
  FlooredBreakdown,
  HiddenCell,
  OtherCrawler,
  PerformancePairRow,
  PerformanceProductRef,
  PerformanceProductRow,
  PerformanceSearch,
  PerformanceSeriesEntry,
  PerformanceSuggestion,
  PerformanceSearchPageRow,
  SearchEngineData,
  SearchFigures,
  SearchPhrases,
  SearchPhraseWindow,
  SearchSeriesEntry,
  UnlistedMark,
  VendorNote,
  VendorPerformanceResponse,
} from '@aeci/shared/api/vendor-performance';
import {
  AI_ASSISTANT_SOURCE_KEY,
  CRAWL_DISPLAY_GROUPS,
  type CrawlDisplayGroup,
  DEFAULT_SEARCH_PAGE_SORT,
  DEFAULT_WINDOW_DAYS,
  MAX_WINDOW_DAYS,
  SEARCH_CONSOLE_STALE_DAYS,
  SEARCH_PHRASE_WINDOWS_MAX,
  type SearchPageSort,
  SMALL_SAMPLE_VIEWS,
  TABLE_FIRST_ROWS,
  type UnlistedReason,
  defaultTableDir,
  pairDisplayNames,
  planSuppression,
} from '@aeci/shared/api/vendor-performance-rules';
import { compareText } from '@aeci/shared/text-sort';

import { addDays, spanDays } from './performance-format';
import {
  PerformanceNoEntitlementError,
  PerformanceSessionError,
  type PerformanceQuery,
  type PerformanceExportQuery,
  type PerformanceSource,
  type PerformanceTableKind,
  type PerformanceTablePages,
  type PerformanceTableQuery,
} from './performance-source';

/**
 * Fixtures for the Performance page (AECI-941): every wireframe state of
 * `docs/design/mockups/vendor-performance-2026-12/`, served through a fake
 * `PerformanceSource` that answers the summary and the two table reads the way the
 * reader will (§4.1): sorted on the "server", searched, sliced, zero rows folded.
 *
 * **Sample data.** Every number is invented. The vendor is the portal preview's
 * Summit BIM. Each state is a small "world" (products, pairs, daily levels), and the
 * builder derives one consistent payload from it for any window and product filter, so
 * a period or product change on the preview answers honestly.
 *
 * **Floor modes.** The builder writes the payload the reader would for the mode:
 * `vendor` floors the cells (null counts), sends no source or country totals and no
 * `other_crawlers`. The vendor-mode page never receives the Other breakdown.
 */

// ─── Seeded numbers ─────────────────────────────────────────────────────────

/** A stable number in [0, 1) for a key (FNV-1a). The same key always gives the same value. */
function unit(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100_000) / 100_000;
}

function between(key: string, lo: number, hi: number): number {
  return lo + Math.floor(unit(key) * (hi - lo + 1));
}

/** Split `total` across `weights` so the parts are whole and add up exactly (largest remainder). */
function allocate(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0 || total <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .filter((x) => weights[x.i]! > 0)
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0 && order.length > 0; k = (k + 1) % order.length, left--) {
    out[order[k]!.i]!++;
  }
  return out;
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

function ref(n: number, name: string): PerformanceProductRef {
  return {
    id: uuid(n),
    name,
    slug: name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, ''),
  };
}

// ─── Worlds ─────────────────────────────────────────────────────────────────

interface FixtureProduct {
  readonly ref: PerformanceProductRef;
  /** Share of the vendor's product views. 0 = no views in any window. */
  readonly weight: number;
  /** An owned product AECi hid from the public site (ruled 2026-12-16, P and Q). */
  readonly hidden?: true;
}

interface FixturePair {
  /** The vendor's product. */
  readonly own: PerformanceProductRef;
  /** The other endpoint. Another of the vendor's products when `ownsBoth`. */
  readonly other: PerformanceProductRef;
  readonly ownsBoth: boolean;
  readonly relation: PerformancePairRow['relation'];
  readonly weight: number;
  readonly crawlWeight: number;
  /**
   * A pair the public site does not show, and why (ruled 2026-12-16, P and Q). `own`
   * says whether it is the vendor's own doing. A vendor never sees a pair that is not.
   */
  readonly unlisted?: { readonly reason: UnlistedReason; readonly own: boolean };
}

type Range = readonly [number, number];

interface FixtureWorld {
  readonly today: string;
  readonly products: readonly FixtureProduct[];
  readonly pairs: readonly FixturePair[];
  readonly startedAt: string;
  readonly claimedAt: string | null;
  readonly classifier: string;
  /** Per-day levels for the whole vendor. */
  readonly daily: { profile: Range; product: Range; pair: Range; crawls: Range };
  /** Growth across a long window: day i is scaled by `0.4 + trend * i / days`. */
  readonly trend?: number;
  /** The previous window's level against this one. */
  readonly previousScale: number;
  readonly clicks: 'available' | 'not_collected';
  readonly degraded?: readonly string[];
  /** `partial`: collection began inside the window, and two days of it failed. */
  readonly search: 'off' | 'on' | 'stale' | 'partial' | 'empty' | 'failed';
  readonly sources: readonly (readonly [string, number])[];
  readonly countries: readonly (readonly [string, number])[];
  readonly suggestions: (w: FixtureWorld) => PerformanceSuggestion[];
  readonly failCrawls?: boolean;
  readonly seam?: { day: string; from: string; to: string };
  readonly pairAttributionSince?: string;
  /** The summary's first page size. The real reader sends `TABLE_FIRST_ROWS`. */
  readonly firstRows?: number;
}

const COMPANY_SLUG = 'summit-bim';
const MODEL = ref(0x101, 'Summit Model Coordination');
const FIELD = ref(0x102, 'Summit Field Issues');
const COORD = ref(0x103, 'Summit Coordinate');
const PROCORE = ref(0x201, 'Procore');
const REVIT = ref(0x202, 'Autodesk Revit');
const REVU = ref(0x203, 'Bluebeam Revu');
const ACUMATICA = ref(0x204, 'Acumatica');
const ACC = ref(0x205, 'Autodesk Construction Cloud');
const ZAPIER = ref(0x206, 'Zapier');

const delivered = { tier: 'delivered', via: null } as const;

const SMALL_PAIRS: readonly FixturePair[] = [
  { own: MODEL, other: PROCORE, ownsBoth: false, relation: delivered, weight: 15, crawlWeight: 38 },
  { own: MODEL, other: REVIT, ownsBoth: false, relation: delivered, weight: 9, crawlWeight: 31 },
  { own: MODEL, other: REVU, ownsBoth: false, relation: delivered, weight: 6, crawlWeight: 22 },
  {
    own: FIELD,
    other: PROCORE,
    ownsBoth: false,
    relation: { tier: 'reachable', via: ZAPIER },
    weight: 8,
    crawlWeight: 19,
  },
  { own: MODEL, other: FIELD, ownsBoth: true, relation: delivered, weight: 7, crawlWeight: 12 },
  {
    own: MODEL,
    other: ACUMATICA,
    ownsBoth: false,
    relation: { tier: 'buildable', via: null },
    weight: 1,
    crawlWeight: 9,
  },
  { own: FIELD, other: ACC, ownsBoth: false, relation: delivered, weight: 0, crawlWeight: 14 },
];

function pairKey(a: PerformanceProductRef, b: PerformanceProductRef): string {
  return a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
}

function canonical(
  a: PerformanceProductRef,
  b: PerformanceProductRef,
): [PerformanceProductRef, PerformanceProductRef] {
  return a.id < b.id ? [a, b] : [b, a];
}

function smallSuggestions(): PerformanceSuggestion[] {
  return [
    {
      kind: 'unconfirmed_flows',
      pair_key: pairKey(MODEL, PROCORE),
      products: canonical(MODEL, PROCORE),
      views: 15,
      unconfirmed: 3,
      href: `/vendor/${COMPANY_SLUG}/integrations`,
    },
    {
      kind: 'missing_docs_link',
      pair_key: pairKey(FIELD, PROCORE),
      products: canonical(FIELD, PROCORE),
      via: ZAPIER,
      outbound_clicks: null,
      views: 6,
      href: `/vendor/${COMPANY_SLUG}/integrations`,
    },
    {
      kind: 'empty_usefulness',
      product: COORD,
      views: 2,
      href: `/vendor/${COMPANY_SLUG}/products/${COORD.slug}`,
    },
  ];
}

const SOURCES: readonly (readonly [string, number])[] = [
  ['Google', 27],
  ['Direct', 18],
  ['Bing', 7],
  ['linkedin.com', 4],
  [AI_ASSISTANT_SOURCE_KEY, 3],
  ['procore.com', 2],
];

const COUNTRIES: readonly (readonly [string, number])[] = [
  ['US', 38],
  ['CA', 9],
  ['GB', 6],
  ['AU', 4],
  ['DE', 2],
  ['unknown', 2],
];

const SMALL_WORLD: FixtureWorld = {
  today: '2026-12-10',
  products: [
    { ref: MODEL, weight: 48 },
    { ref: FIELD, weight: 21 },
    { ref: COORD, weight: 2 },
  ],
  pairs: SMALL_PAIRS,
  startedAt: '2026-07-14',
  claimedAt: '2026-10-20',
  classifier: 'tc-2026.12.1',
  daily: { profile: [0, 1], product: [0, 4], pair: [0, 3], crawls: [10, 17] },
  previousScale: 0.82,
  clicks: 'not_collected',
  search: 'off',
  sources: SOURCES,
  countries: COUNTRIES,
  suggestions: smallSuggestions,
};

// The "not on the public site" rows (ruled 2026-12-16, P and Q). An operator sees four
// unlisted integrations and one hidden product. A vendor sees the two integrations it
// retired or vetoed itself and its own hidden product. The pair another vendor retired
// and the pair with another vendor's hidden product stay out of vendor mode entirely.
const QUIET = ref(0x104, 'Summit Quiet Survey');
const HUSHED = ref(0x207, 'Hushed Takeoff');
const UNLISTED_WORLD: FixtureWorld = {
  ...SMALL_WORLD,
  search: 'on',
  products: [...SMALL_WORLD.products, { ref: QUIET, weight: 5, hidden: true }],
  pairs: [
    ...SMALL_PAIRS,
    {
      own: FIELD,
      other: REVIT,
      ownsBoth: false,
      relation: delivered,
      weight: 4,
      crawlWeight: 6,
      unlisted: { reason: 'retired', own: true },
    },
    {
      own: MODEL,
      other: ACC,
      ownsBoth: false,
      relation: delivered,
      weight: 3,
      crawlWeight: 5,
      unlisted: { reason: 'vetoed', own: true },
    },
    {
      own: COORD,
      other: PROCORE,
      ownsBoth: false,
      relation: delivered,
      weight: 3,
      crawlWeight: 4,
      unlisted: { reason: 'retired', own: false },
    },
    {
      own: MODEL,
      other: HUSHED,
      ownsBoth: false,
      relation: delivered,
      weight: 2,
      crawlWeight: 3,
      unlisted: { reason: 'product_hidden', own: false },
    },
  ],
};

/** The row mark one mode sees, or `null` when the row stays out of that mode. */
function markFor(
  mode: FloorMode,
  unlisted: { reason: UnlistedReason; own: boolean } | undefined,
): UnlistedMark | null | undefined {
  if (!unlisted) return undefined;
  if (mode === 'vendor') return unlisted.own ? {} : null;
  return { reasons: [unlisted.reason] };
}

// The large vendor (ruled 2026-12-15): 100 products, 400 integrations, so every
// large-list control shows. Production's largest vendor has 24 products.
const LG_A = [
  'Model',
  'Field',
  'Site',
  'Cost',
  'Bid',
  'Plan',
  'Clash',
  'Punch',
  'Survey',
  'Quantity',
  'Schedule',
  'Submittal',
  'Safety',
  'Asset',
  'Drawing',
  'Point Cloud',
  'Energy',
  'Structural',
  'MEP',
  'Takeoff',
];
const LG_B = ['Coordination', 'Issues', 'Review', 'Tracker', 'Viewer'];
const LG_OTHER = [
  'Procore',
  'Autodesk Revit',
  'Bluebeam Revu',
  'Autodesk Construction Cloud',
  'Acumatica',
  'Navisworks',
  'Oracle Primavera P6',
  'Microsoft Teams',
  'Trimble Connect',
  'Egnyte',
  'Sage Intacct',
  'SharePoint',
  'Autodesk Civil 3D',
  'Tekla Structures',
  'Microsoft Project',
  'Smartsheet',
  'Box',
  'Dropbox',
  'Power BI',
  'Asana',
];

function largeWorld(): FixtureWorld {
  const names = LG_B.flatMap((b) => LG_A.map((a) => `Summit ${a} ${b}`));
  // A stable shuffle, so the busiest products are spread across the alphabet.
  names.sort((x, y) => unit(`order:${x}`) - unit(`order:${y}`));
  const products: FixtureProduct[] = names.map((name, i) => ({
    ref: ref(0x1000 + i, name),
    weight: i < 47 ? Math.max(1, Math.round(1400 * 0.86 ** i)) : 0,
  }));
  const others = LG_OTHER.map((name, i) => ref(0x3000 + i, name));
  const pairs: FixturePair[] = [];
  for (let i = 0; i < 400; i++) {
    const own = products[i % 100]!.ref;
    const other = others[(i * 7 + Math.floor(i / 100)) % others.length]!;
    const tier = i % 4 === 1 ? 'reachable' : i % 4 === 3 ? 'buildable' : 'delivered';
    pairs.push({
      own,
      other,
      ownsBoth: false,
      relation: { tier, via: tier === 'reachable' ? ZAPIER : null },
      weight: i < 188 ? Math.max(1, Math.round(300 * 0.965 ** i)) : 0,
      crawlWeight: between(`crawl:${i}`, 3, 60),
    });
  }
  return {
    today: '2026-12-10',
    products,
    pairs,
    startedAt: '2026-07-14',
    claimedAt: '2026-10-20',
    classifier: 'tc-2026.12.1',
    daily: { profile: [30, 52], product: [160, 300], pair: [90, 180], crawls: [1400, 1900] },
    previousScale: 0.9,
    clicks: 'available',
    search: 'off',
    sources: [
      ['Google', 1904],
      ['Direct', 1210],
      ['Bing', 388],
      ['linkedin.com', 141],
      [AI_ASSISTANT_SOURCE_KEY, 96],
      ['procore.com', 52],
      ['autodesk.com', 31],
      ['Reddit', 3],
    ],
    countries: [
      ['US', 2369],
      ['CA', 402],
      ['GB', 371],
      ['AU', 288],
      ['DE', 166],
      ['IN', 104],
      ['unknown', 82],
      ['NL', 41],
      ['IS', 3],
    ],
    suggestions: (w) => {
      const busiest = w.pairs[0]!;
      const third = w.pairs[3]!;
      const idle = w.products.find((p) => p.weight === 0)!.ref;
      return [
        {
          kind: 'unconfirmed_flows',
          pair_key: pairKey(busiest.own, busiest.other),
          products: canonical(busiest.own, busiest.other),
          views: 300,
          unconfirmed: 3,
          href: `/vendor/${COMPANY_SLUG}/integrations`,
        },
        {
          kind: 'missing_docs_link',
          pair_key: pairKey(third.own, third.other),
          products: canonical(third.own, third.other),
          via: null,
          outbound_clicks: null,
          views: 9,
          href: `/vendor/${COMPANY_SLUG}/integrations`,
        },
        {
          kind: 'empty_usefulness',
          product: idle,
          views: 0,
          href: `/vendor/${COMPANY_SLUG}/products/${idle.slug}`,
        },
      ];
    },
  };
}

// ─── The payload builder ────────────────────────────────────────────────────

const GROUP_SHARE: Record<CrawlDisplayGroup, number> = {
  search_indexing: 0.143,
  ai_search_indexing: 0.027,
  ai_training: 0.034,
  assistant_fetch: 0.017,
  other: 0,
};

const GROUP_CRAWLERS: Record<CrawlDisplayGroup, readonly (readonly [string, number])[]> = {
  search_indexing: [
    ['Googlebot', 38],
    ['Bingbot', 21],
  ],
  ai_search_indexing: [
    ['OAI-SearchBot', 6],
    ['Claude-SearchBot', 3],
    ['PerplexityBot', 2],
  ],
  ai_training: [
    ['GPTBot', 9],
    ['ClaudeBot', 5],
  ],
  assistant_fetch: [
    ['ChatGPT-User', 4],
    ['Claude-User', 2],
    ['Perplexity-User', 1],
  ],
  other: [],
};

/** What sits inside Other, by stored label. Operator only. `null` = no recognisable name. */
const OTHER_PARTS: readonly (readonly [string | null, number])[] = [
  [null, 112],
  ['PetalBot', 24],
  ['Amazonbot', 19],
  ['AhrefsBot', 9],
  ['SemrushBot', 6],
  ['YandexBot', 13],
  ['meta-externalagent', 12],
  ['Baiduspider', 9],
  ['Bytespider', 8],
  ['LinkedInBot', 4],
  ['Slackbot', 3],
  ['CCBot', 6],
];

interface Window {
  from: string;
  to: string;
  days: number;
  previous: { from: string; to: string };
}

/**
 * The fixture's stand-in for `SPA_ENTITY_ATTRIBUTION_STARTS_AT`: inside the default
 * window, so the preview shows the seam note the way a report spanning the change does.
 */
export const FIXTURE_IN_APP_NAVIGATION_SINCE = '2026-11-20';

function windowFor(world: FixtureWorld, query: PerformanceQuery): Window {
  const to = query.to ?? addDays(world.today, -1);
  const from = query.from ?? addDays(to, -(DEFAULT_WINDOW_DAYS - 1));
  const days = spanDays(from, to);
  return { from, to, days, previous: { from: addDays(from, -days), to: addDays(from, -1) } };
}

interface DayFigures {
  profile: number;
  product: number;
  pair: number;
  clicks: number;
  crawls: number;
}

/** One day's figures for the whole vendor, or null when the day was not measured. */
function dayFigures(
  world: FixtureWorld,
  day: string,
  scale: number,
  index: number,
  days: number,
): DayFigures | null {
  if (day < world.startedAt) return null;
  if (world.degraded?.includes(day)) return null;
  const grow = world.trend ? 0.4 + (world.trend * index) / Math.max(1, days) : 1;
  const f = (metric: string, [lo, hi]: Range) =>
    Math.round(between(`${metric}:${day}`, lo, hi) * scale * grow);
  const product = f('product', world.daily.product);
  return {
    profile: f('profile', world.daily.profile),
    product,
    pair: f('pair', world.daily.pair),
    clicks: Math.round(product * 0.12),
    crawls: f('crawls', world.daily.crawls),
  };
}

interface Built {
  response: VendorPerformanceResponse;
  products: PerformanceProductRow[];
  pairs: PerformancePairRow[];
  searchPages: PerformanceSearchPageRow[];
}

function build(world: FixtureWorld, query: PerformanceQuery, mode: FloorMode): Built {
  const win = windowFor(world, query);
  const picked = query.product ? world.products.find((p) => p.ref.id === query.product) : null;
  const weightSum = world.products.reduce((a, p) => a + p.weight, 0) || 1;
  const share = picked ? picked.weight / weightSum : 1;
  const crawlShare = picked ? Math.max(0.15, share) : 1;
  const collected = world.clicks === 'available';

  const series = (start: string, scale: number): PerformanceSeriesEntry[] =>
    Array.from({ length: win.days }, (_, i) => {
      const day = addDays(start, i);
      const fig = dayFigures(world, day, scale, i, win.days);
      if (!fig) {
        return {
          day,
          unavailable: true,
          reason: day < world.startedAt ? 'before_measurement' : 'degraded',
        } as const;
      }
      return {
        day,
        profile_views: picked ? null : fig.profile,
        product_views: Math.round(fig.product * share),
        pair_views: Math.round(fig.pair * share),
        outbound_clicks: collected ? Math.round(fig.clicks * share) : null,
      };
    });

  const current = series(win.from, 1);
  const previous = series(win.previous.from, world.previousScale);
  const sum = (s: PerformanceSeriesEntry[], key: 'product_views' | 'pair_views') =>
    s.reduce((a, d) => a + ('unavailable' in d ? 0 : d[key]), 0);
  const sumNullable = (s: PerformanceSeriesEntry[], key: 'profile_views' | 'outbound_clicks') =>
    s.reduce((a, d) => a + ('unavailable' in d ? 0 : (d[key] ?? 0)), 0);
  // The previous period is compared only when all of it is measured (§4.1, AECI-940).
  const beforeMeasurement = (d: PerformanceSeriesEntry) =>
    'unavailable' in d && d.reason === 'before_measurement';
  const prevMeasured = !previous.some(beforeMeasurement);
  const count = (cur: number, prev: number) => ({
    current: cur,
    previous: prevMeasured ? prev : null,
  });

  const crawlSum = (start: string, scale: number) =>
    Array.from({ length: win.days }, (_, i) => {
      const day = addDays(start, i);
      if (day < world.startedAt) return 0;
      const grow = world.trend ? 0.4 + (world.trend * i) / win.days : 1;
      return Math.round(between(`crawls:${day}`, ...world.daily.crawls) * scale * grow);
    }).reduce((a, b) => a + b, 0);
  const crawlsNow = Math.round(crawlSum(win.from, 1) * crawlShare);
  const crawlsPrev = Math.round(crawlSum(win.previous.from, world.previousScale) * crawlShare);
  const assistNow = Math.round(crawlsNow * GROUP_SHARE.assistant_fetch);
  const assistPrev = Math.round(crawlsPrev * GROUP_SHARE.assistant_fetch);

  const productViews = sum(current, 'product_views');
  const pairViews = sum(current, 'pair_views');
  const clicksNow = sumNullable(current, 'outbound_clicks');

  // ── Tables ──
  const pool = picked ? [picked] : world.products;
  const views = allocate(
    productViews,
    pool.map((p) => p.weight),
  );
  const prevViews = allocate(
    sum(previous, 'product_views'),
    pool.map((p) => p.weight * (0.75 + unit(`prev:${p.ref.id}`) * 0.5)),
  );
  const pairPool = picked
    ? world.pairs.filter((p) => p.own.id === picked.ref.id || p.other.id === picked.ref.id)
    : world.pairs;
  const pairViewsSplit = allocate(
    pairViews,
    pairPool.map((p) => p.weight),
  );
  const pairPrevSplit = allocate(
    sum(previous, 'pair_views'),
    pairPool.map((p) => p.weight * (0.7 + unit(`pprev:${p.own.id}:${p.other.id}`) * 0.6)),
  );
  const pairCrawls = allocate(
    Math.round(crawlsNow * 0.6),
    pairPool.map((p) => p.crawlWeight),
  );
  const pairCrawlsPrev = allocate(
    Math.round(crawlsPrev * 0.6),
    pairPool.map((p) => p.crawlWeight),
  );
  const pairAssist = allocate(
    assistNow,
    pairPool.map((p) => p.weight),
  );
  const pairAssistPrev = allocate(
    assistPrev,
    pairPool.map((p) => p.weight),
  );

  const pairs: PerformancePairRow[] = pairPool.flatMap((p, i) => {
    const mark = markFor(mode, p.unlisted);
    if (mark === null) return [];
    const v = pairViewsSplit[i]!;
    const pv = pairPrevSplit[i]!;
    const clicks = (n: number) =>
      collected
        ? {
            to_you: Math.round(n * 0.2),
            shared: Math.round(n * 0.07),
            elsewhere: Math.round(n * 0.25),
          }
        : null;
    const row: PerformancePairRow = {
      pair_key: pairKey(p.own, p.other),
      products: canonical(p.own, p.other),
      owns_both: p.ownsBoth,
      // An unlisted pair has no relation the public site states.
      relation: mark ? { tier: null, via: null } : p.relation,
      views: v,
      crawls: world.failCrawls ? null : pairCrawls[i]!,
      assistant_fetches: world.failCrawls ? null : pairAssist[i]!,
      outbound_clicks: clicks(v),
      previous: prevMeasured
        ? {
            views: pv,
            crawls: world.failCrawls ? null : pairCrawlsPrev[i]!,
            assistant_fetches: world.failCrawls ? null : pairAssistPrev[i]!,
            outbound_clicks: clicks(pv),
          }
        : null,
      ...(mark ? { unlisted: mark } : {}),
    };
    return [row];
  });

  const products: PerformanceProductRow[] = pool.map((p, i) => {
    const pairSum = pairs
      .filter((r) => r.products.some((x) => x.id === p.ref.id))
      .reduce((a, r) => a + r.views, 0);
    const pairPrev = pairs
      .filter((r) => r.products.some((x) => x.id === p.ref.id))
      .reduce((a, r) => a + (r.previous?.views ?? 0), 0);
    return {
      product: p.ref,
      views: views[i]!,
      pair_views: pairSum,
      outbound_clicks: collected ? Math.round(views[i]! * 0.1) : null,
      previous: prevMeasured
        ? {
            views: prevViews[i]!,
            pair_views: pairPrev,
            outbound_clicks: collected ? Math.round(prevViews[i]! * 0.1) : null,
          }
        : null,
      ...(p.hidden ? { unlisted: markFor(mode, { reason: 'product_hidden', own: true })! } : {}),
    };
  });

  // ── Crawls ──
  const groupCounts = new Map<CrawlDisplayGroup, number>();
  let named = 0;
  for (const g of CRAWL_DISPLAY_GROUPS) {
    if (g === 'other') continue;
    const n = g === 'assistant_fetch' ? assistNow : Math.round(crawlsNow * GROUP_SHARE[g]);
    groupCounts.set(g, n);
    named += n;
  }
  const otherCount = Math.max(0, crawlsNow - named);
  groupCounts.set('other', otherCount);
  const groups: CrawlGroup[] = CRAWL_DISPLAY_GROUPS.map((g) => {
    const n = groupCounts.get(g) ?? 0;
    const split = allocate(
      n,
      GROUP_CRAWLERS[g].map(([, w]) => w),
    );
    return {
      group: g,
      count: n,
      crawlers: GROUP_CRAWLERS[g]
        .map(([bot_name], i) => ({ bot_name, count: split[i]! }))
        .filter((c) => c.count > 0),
    };
  });
  const otherSplit = allocate(
    otherCount,
    OTHER_PARTS.map(([, w]) => w),
  );
  const otherCrawlers: OtherCrawler[] = OTHER_PARTS.map(([bot_name], i) => ({
    bot_name,
    count: otherSplit[i]!,
  }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count);

  // ── Sources and countries ──
  const arrivals = productViews + (picked ? 0 : sumNullable(current, 'profile_views'));
  const breakdown = (weights: readonly (readonly [string, number])[]): FlooredBreakdown => {
    if (arrivals < SMALL_SAMPLE_VIEWS) {
      return { unavailable: 'small_sample', rows: arrivals, cause: 'too_few_views' };
    }
    const counts = allocate(
      arrivals,
      weights.map(([, w]) => w),
    );
    const counted = weights
      .map(([key], i) => ({ key, count: counts[i]! }))
      .filter((c) => c.count > 0)
      .sort((a, b) => b.count - a.count || compareText(a.key, b.key));
    // The reader's rule, in one place (`planSuppression`, §2.4).
    const plan = planSuppression(counted.map((c) => c.count));
    const cells: CountedCell[] = counted.map((c, i) => ({
      key: c.key,
      count: c.count,
      below_floor: plan.belowFloor.includes(i),
      complementary: plan.complementary.includes(i),
    }));
    const total = cells.reduce((a, c) => a + c.count, 0);
    if (mode === 'vendor') {
      if (plan.withhold) {
        return { unavailable: 'small_sample', rows: arrivals, cause: 'protects_small_groups' };
      }
      // The cells it sees, then the hidden ones by key, with no flag and no count.
      const shown = cells.filter((c) => !c.below_floor && !c.complementary);
      const hidden: HiddenCell[] = cells
        .filter((c) => c.below_floor || c.complementary)
        .map((c) => ({ key: c.key, count: null }))
        .sort((a, b) => compareText(a.key, b.key));
      return { cells: [...shown, ...hidden] };
    }
    return plan.withhold
      ? { cells, total, small_sample: true, withheld_cause: 'protects_small_groups' }
      : { cells, total };
  };
  const sources = breakdown(world.sources);
  const countries = breakdown(world.countries);

  // ── Notes ──
  const notes: VendorNote[] = [
    {
      code: 'classification_is_heuristic',
      severity: 'info',
      message: 'Views exclude rows classed as automation; the classes are a heuristic.',
    },
  ];
  const unmeasured = current.filter(beforeMeasurement).length;
  if (unmeasured > 0) {
    notes.push({
      code: 'window_partly_measured',
      severity: 'warn',
      message: 'The window starts before the traffic records.',
      params: {
        measured_from: world.startedAt,
        measured_days: win.days - unmeasured,
        days: win.days,
      },
    });
  }
  // AECI-940, ruled 2026-12-16: both modes carry the in-app navigation seam, like the
  // reader, when the window or its previous period starts before it.
  if (win.previous.from < FIXTURE_IN_APP_NAVIGATION_SINCE) {
    notes.push({
      code: 'in_app_navigation_counted_from',
      severity: 'info',
      message: 'Product and profile views count in-app visits from the seam on.',
      params: { since: FIXTURE_IN_APP_NAVIGATION_SINCE },
    });
  }
  const degradedDays = current.filter((d) => 'unavailable' in d && d.reason === 'degraded').length;
  if (degradedDays > 0) {
    notes.push({
      code: 'series_spans_degraded_days',
      severity: 'warn',
      message: 'Some days were measured with part of the recording down.',
      params: { degraded_days: degradedDays, requested: win.days * 2 },
    });
  }
  if (world.seam && world.seam.day > win.from && world.seam.day <= win.to) {
    notes.push({
      code: 'classification_version_seam',
      severity: 'info',
      message: 'The window spans a classifier version change.',
      params: {
        from_version: world.seam.from,
        to_version: world.seam.to,
        changed_on: world.seam.day,
      },
    });
  }
  if (world.pairAttributionSince && win.from < world.pairAttributionSince) {
    notes.push({
      code: 'pair_attribution_starts_at',
      severity: 'info',
      message: 'Integration page views are attributed from the boundary on.',
      params: { since: world.pairAttributionSince },
    });
  }
  const hidesCells = (b: FlooredBreakdown) =>
    'cells' in b && b.cells.some((c) => c.count === null || c.below_floor || c.complementary);
  if (hidesCells(sources) || hidesCells(countries)) {
    notes.push({
      code: 'small_group_suppressed',
      severity: 'info',
      message:
        mode === 'operator'
          ? 'A vendor sees the marked source and country cells as "Hidden for privacy".'
          : 'Some source and country cells are hidden for privacy.',
    });
  }
  if ('cells' in sources) {
    notes.push({
      code: 'referrer_source_is_unverified',
      severity: 'info',
      message: 'A referrer source is what the browser claimed.',
    });
  }
  if (world.failCrawls) {
    notes.push({
      code: 'partial_failure',
      severity: 'warn',
      message: 'Crawl counts did not load.',
      params: { section: 'crawls' },
    });
  }
  const { search, pages: searchPages } = searchFor(world, query, mode);
  if (world.search === 'failed') {
    notes.push({
      code: 'partial_failure',
      severity: 'warn',
      message: 'Search figures did not load.',
      params: { section: 'search' },
    });
  }
  for (const engine of ['google', 'bing'] as const) {
    const e = search[engine];
    if ('unavailable' in e && e.unavailable === 'not_connected') {
      notes.push({
        code: 'search_console_not_connected',
        severity: 'info',
        message: 'Search console data is not connected.',
        params: { engine },
      });
    } else if ('stale' in e && e.stale) {
      notes.push({
        code: 'search_console_stale',
        severity: 'warn',
        message: `The last search console pull is older than ${SEARCH_CONSOLE_STALE_DAYS} days.`,
        params: { engine, last_pulled_at: e.last_pulled_at },
      });
    }
  }

  const sortedProducts = sortRows('products', products, 'views', 'desc');
  const sortedPairs = sortRows('pairs', pairs, 'views', 'desc');
  const first = world.firstRows ?? TABLE_FIRST_ROWS;
  const firstPage = <T extends PerformanceProductRow | PerformancePairRow>(rows: T[]) => {
    const listed = rows.filter((r) => !r.unlisted);
    const active = listed.filter((r) => !isIdle(r));
    return {
      floor_mode: mode,
      rows: active.slice(0, first),
      total: active.length,
      zero_activity: listed.length - active.length,
      unlisted: rows.filter((r) => r.unlisted && !isIdle(r)).length,
      offset: 0,
      limit: Math.max(1, first),
    };
  };

  const response: VendorPerformanceResponse = {
    floor_mode: mode,
    window: {
      from: win.from,
      to: win.to,
      days: win.days,
      timezone: 'UTC',
      previous: win.previous,
    },
    measurement: {
      started_at: world.startedAt,
      earliest_available_day: laterDay(world.startedAt, addDays(world.today, -MAX_WINDOW_DAYS)),
      classifier_version: world.classifier,
      claimed_at: world.claimedAt,
      last_refreshed_at: `${world.today}T00:52:00.000Z`,
      outbound_clicks: world.clicks,
      outbound_clicks_from: collected ? world.startedAt : null,
    },
    scope: {
      product: picked ? picked.ref : null,
      products: world.products
        .filter((p) => !p.hidden)
        .map((p) => p.ref)
        .sort((a, b) => compareText(a.name, b.name)),
    },
    totals: {
      profile_views: picked
        ? { not_applicable: true }
        : count(sumNullable(current, 'profile_views'), sumNullable(previous, 'profile_views')),
      product_views: count(productViews, sum(previous, 'product_views')),
      pair_views: count(pairViews, sum(previous, 'pair_views')),
      outbound_clicks: collected
        ? count(clicksNow, sumNullable(previous, 'outbound_clicks'))
        : { unavailable: 'not_collected' },
      crawls: world.failCrawls ? { unavailable: 'failed' } : count(crawlsNow, crawlsPrev),
      assistant_fetches: world.failCrawls
        ? { unavailable: 'failed' }
        : count(assistNow, assistPrev),
    },
    series: current,
    previous_series: previous,
    products: firstPage(sortedProducts),
    pairs: firstPage(sortedPairs),
    crawls: world.failCrawls ? { unavailable: 'failed' } : { groups },
    ...(mode === 'operator'
      ? {
          other_crawlers: world.failCrawls ? ({ unavailable: 'failed' } as const) : otherCrawlers,
        }
      : {}),
    sources,
    countries,
    search,
    suggestions: world
      .suggestions(world)
      .filter((s) =>
        picked
          ? 'product' in s
            ? s.product.id === picked.ref.id
            : s.products.some((x) => x.id === picked.ref.id)
          : true,
      ),
    notes,
  };
  return { response, products, pairs, searchPages };
}

function laterDay(a: string, b: string): string {
  return a > b ? a : b;
}

const SEARCH_FLOOR_DAY = '2026-07-05';

/** What each search state has stored. Runs are weekly, Sunday 22:05 UTC, to 3 days back. */
function searchStorage(world: FixtureWorld): {
  first: string;
  last: string;
  pulledAt: string;
  missing: readonly string[];
} {
  // The newest Sunday run on or before the fixture's day.
  const weekday = new Date(`${world.today}T00:00:00Z`).getUTCDay();
  const run = addDays(world.today, weekday === 0 ? -7 : -weekday);
  const at = world.search === 'stale' ? addDays(run, -14) : run;
  const last = addDays(at, -3);
  const partial = world.search === 'partial';
  return {
    first: partial ? addDays(last, -17) : SEARCH_FLOOR_DAY,
    last,
    pulledAt: `${at}T22:05:00.000Z`,
    missing: partial ? [addDays(last, -9), addDays(last, -8)] : [],
  };
}

interface SearchSums {
  impressions: number;
  clicks: number;
  weighted: number;
}

function searchFigures(s: SearchSums): SearchFigures {
  return {
    impressions: s.impressions,
    clicks: s.clicks,
    ctr: s.impressions > 0 ? s.clicks / s.impressions : null,
    position: s.impressions > 0 ? s.weighted / s.impressions : null,
  };
}

/** One page's figures on one day, the same in every state and window. */
function searchPageDay(url: string, level: number, day: string): SearchSums {
  const impressions = between(`${url}|${day}|shown`, 0, level);
  const clicks = Math.min(impressions, unit(`${url}|${day}|click`) < impressions / 40 ? 1 : 0);
  const position = 4 + unit(`${url}|place`) * 24 + unit(`${url}|${day}|place`) * 3;
  return { impressions, clicks, weighted: impressions * position };
}

/** Google's block and every row of its pages table, the way the reader builds them. */
function searchFor(
  world: FixtureWorld,
  query: PerformanceQuery,
  mode: FloorMode,
): { search: PerformanceSearch; pages: PerformanceSearchPageRow[] } {
  const bing = { unavailable: 'not_connected' as const };
  if (world.search === 'off' || world.search === 'failed') {
    const unavailable = world.search === 'off' ? ('not_connected' as const) : ('failed' as const);
    return { search: { google: { unavailable }, bing }, pages: [] };
  }
  const win = windowFor(world, query);
  const store = searchStorage(world);
  const stored = (day: string) =>
    day >= store.first && day <= store.last && !store.missing.includes(day);

  const site = 'https://www.aecintegrations.com';
  type Page = {
    url: string;
    level: number;
    entity: PerformanceSearchPageRow['entity'];
    /** `null`: the page counts in the totals and this mode gets no row for it. */
    mark: UnlistedMark | null | undefined;
  };
  const all: Page[] = [
    ...world.products.map(
      (p): Page => ({
        url: `${site}/products/${p.ref.slug}`,
        level: p.weight === 0 ? 0 : 4 + Math.min(p.weight, 20),
        entity: { type: 'product', product: p.ref },
        mark: p.hidden ? (mode === 'operator' ? { reasons: ['product_hidden'] } : {}) : undefined,
      }),
    ),
    ...world.pairs.map(
      (p): Page => ({
        url: `${site}/products/${p.own.slug}/integrations/${p.other.slug}`,
        level: p.weight === 0 ? 0 : 3 + Math.min(p.weight, 15),
        entity: { type: 'pair', products: canonical(p.own, p.other) },
        mark: markFor(mode, p.unlisted),
      }),
    ),
  ];
  const profile: Page = {
    url: `${site}/vendors/${COMPANY_SLUG}`,
    level: 9,
    entity: { type: 'vendor', vendor: { id: uuid(0x1), name: 'Summit BIM', slug: COMPANY_SLUG } },
    mark: undefined,
  };
  const inScope = (p: Page) =>
    !query.product ||
    (p.entity.type === 'product' && p.entity.product.id === query.product) ||
    (p.entity.type === 'pair' && p.entity.products.some((x) => x.id === query.product));
  const pages = (world.search === 'empty' ? [] : [...all, profile]).filter(inScope);

  const zero = (): SearchSums => ({ impressions: 0, clicks: 0, weighted: 0 });
  const add = (to: SearchSums, s: SearchSums) => {
    to.impressions += s.impressions;
    to.clicks += s.clicks;
    to.weighted += s.weighted;
  };
  const days = (from: string) => Array.from({ length: win.days }, (_, i) => addDays(from, i));
  const total = zero();
  const before = zero();
  const perPage = pages.map(() => zero());
  const series = days(win.from).map((day): SearchSeriesEntry => {
    if (!stored(day)) {
      const reason =
        day > store.last ? 'waiting' : day < store.first ? 'before_collection' : 'missing';
      return { day, unavailable: true, reason };
    }
    const sum = zero();
    pages.forEach((p, i) => {
      const s = searchPageDay(p.url, p.level, day);
      add(sum, s);
      add(perPage[i]!, s);
    });
    add(total, sum);
    return { day, ...searchFigures(sum) };
  });
  const previousDays = days(win.previous.from).filter(stored);
  for (const day of previousDays) {
    for (const p of pages) add(before, searchPageDay(p.url, p.level, day));
  }
  const gaps = (reason: string) =>
    series.filter((d) => 'unavailable' in d && d.reason === reason).length;
  const daysStored = series.filter((d) => !('unavailable' in d)).length;

  const rows = sortSearchRows(
    pages.flatMap((p, i): PerformanceSearchPageRow[] => {
      const s = perPage[i]!;
      // Google reports only pages it showed.
      if (p.mark === null || s.impressions === 0) return [];
      return [
        {
          url: p.url,
          entity: p.entity,
          ...searchFigures(s),
          ...(p.mark ? { unlisted: p.mark } : {}),
        },
      ];
    }),
    DEFAULT_SEARCH_PAGE_SORT,
    defaultTableDir(DEFAULT_SEARCH_PAGE_SORT),
  );
  const listed = rows.filter((r) => !r.unlisted);
  const comparable = daysStored === win.days && previousDays.length === win.days;
  const google: SearchEngineData = {
    totals: daysStored > 0 ? searchFigures(total) : null,
    previous: comparable ? searchFigures(before) : null,
    series,
    coverage: {
      stored_from: store.first,
      newest_day: store.last,
      days_stored: daysStored,
      days_waiting: gaps('waiting'),
      days_missing: gaps('missing'),
      days_before_collection: gaps('before_collection'),
      days_truncated: 0,
      previous_days_stored: previousDays.length,
    },
    last_pulled_at: store.pulledAt,
    stale: world.search === 'stale',
    pages: {
      floor_mode: mode,
      rows: listed.slice(0, TABLE_FIRST_ROWS),
      total: listed.length,
      zero_activity: 0,
      unlisted: rows.length - listed.length,
      offset: 0,
      limit: TABLE_FIRST_ROWS,
    },
    // Operator mode only (ruling X): the vendor reader never sends phrases.
    ...(mode === 'operator' ? { phrases: phrasesFor(world, store.last, win) } : {}),
  };
  return { search: { google, bing }, pages: rows };
}

const PHRASES = [
  'summit model coordination',
  'summit bim integrations',
  'procore model coordination integration',
  'revit clash detection sync',
  'summit field issues app',
  'bim issue tracking software',
  'connect revit to procore',
  'model coordination pricing',
  'bluebeam revu issue sync',
  'construction issue management integrations',
] as const;

/** The 28-day windows, a week apart, that touch the report window. Newest first. */
function phrasesFor(
  world: FixtureWorld,
  last: string,
  win: { from: string; to: string },
): SearchPhrases {
  const windows: SearchPhraseWindow[] = [];
  for (let to = last; to >= win.from; to = addDays(to, -7)) {
    const from = addDays(to, -27);
    if (from > win.to) continue;
    windows.push({
      from,
      to,
      phrases:
        world.search === 'empty'
          ? []
          : PHRASES.map((query, i) => ({
              query,
              impressions: between(`${query}|${to}`, 60 - i * 5, 110 - i * 8),
              clicks: Math.max(0, 5 - i),
              position: 5 + unit(query) * 18,
              pages: 1 + (i % 3),
            })),
    });
  }
  return { windows: windows.slice(0, SEARCH_PHRASE_WINDOWS_MAX), windows_total: windows.length };
}

function searchRowName(r: PerformanceSearchPageRow): string {
  switch (r.entity.type) {
    case 'product':
      return r.entity.product.name;
    case 'vendor':
      return r.entity.vendor.name;
    case 'pair':
      return pairDisplayNames(
        r.entity.products[0].name,
        r.entity.products[1].name,
        compareText,
      ).join(' ');
  }
}

/** The reader's order: the sort, then clicks, times shown, name and address. */
function sortSearchRows(
  rows: readonly PerformanceSearchPageRow[],
  sort: SearchPageSort,
  dir: 'asc' | 'desc',
): PerformanceSearchPageRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const name = compareText(searchRowName(a), searchRowName(b));
    const primary =
      sort === 'name' ? sign * name : sign * (Number(a[sort] ?? 0) - Number(b[sort] ?? 0));
    return (
      primary ||
      b.clicks - a.clicks ||
      b.impressions - a.impressions ||
      name ||
      (a.url < b.url ? -1 : 1)
    );
  });
}

// ─── Table reads ────────────────────────────────────────────────────────────

/** No views and no clicks: folded away (crawls do not count as activity). */
function isIdle(row: PerformanceProductRow | PerformancePairRow): boolean {
  const clicks =
    row.outbound_clicks === null
      ? 0
      : typeof row.outbound_clicks === 'number'
        ? row.outbound_clicks
        : row.outbound_clicks.to_you + row.outbound_clicks.shared + row.outbound_clicks.elsewhere;
  return row.views === 0 && clicks === 0;
}

function rowName(row: PerformanceProductRow | PerformancePairRow): string {
  if ('product' in row) return row.product.name;
  // The displayed pair name, A to Z, as the reader's `name` sort orders it.
  return pairDisplayNames(row.products[0].name, row.products[1].name, compareText).join(' ');
}

function rowId(row: PerformanceProductRow | PerformancePairRow): string {
  return 'product' in row ? row.product.id : row.pair_key;
}

function sortValue(row: PerformanceProductRow | PerformancePairRow, sort: string): number {
  if (sort === 'change') return row.views - (row.previous?.views ?? 0);
  if (sort === 'outbound_clicks') {
    const c = row.outbound_clicks;
    return c === null ? 0 : typeof c === 'number' ? c : c.to_you;
  }
  const v = (row as unknown as Record<string, unknown>)[sort];
  return typeof v === 'number' ? v : 0;
}

function sortRows<T extends PerformanceProductRow | PerformancePairRow>(
  _kind: PerformanceTableKind,
  rows: readonly T[],
  sort: string,
  dir: 'asc' | 'desc',
): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    // The `change` sort puts rows with no previous figure last, in either direction.
    if (sort === 'change' && (a.previous === null) !== (b.previous === null)) {
      return a.previous === null ? 1 : -1;
    }
    const primary =
      sort === 'name'
        ? compareText(rowName(a), rowName(b)) * sign
        : (sortValue(a, sort) - sortValue(b, sort)) * sign;
    return primary || compareText(rowName(a), rowName(b)) || (rowId(a) < rowId(b) ? -1 : 1);
  });
}

// ─── States ─────────────────────────────────────────────────────────────────

export const PERFORMANCE_FIXTURE_STATES = [
  'default',
  'zero',
  'first',
  'small',
  'loading',
  'failed',
  'failed-session',
  'partial',
  'degraded',
  'search-on',
  'search-compared',
  'search-partial',
  'search-waiting',
  'search-empty',
  'search-stale',
  'search-large',
  'search-failed',
  'long',
  'drill',
  'large',
  'large-more',
  'product-selected',
  'unlisted-none',
  'unlisted-some',
  'unlisted-on',
  'noent',
  'noent-connector',
] as const;
export type PerformanceFixtureState = (typeof PERFORMANCE_FIXTURE_STATES)[number];

export interface PerformanceFixture {
  readonly state: PerformanceFixtureState;
  /** What the state shows, for the preview's picker. */
  readonly label: string;
  /** The day the fixture was made for. The period presets end the day before. */
  readonly today: string;
  /** The page's starting filters. */
  readonly initialQuery: PerformanceQuery;
  /** The preview opens the first integration row and shows the chart as a table. */
  readonly drill?: boolean;
  /** The preview presses both "Show N not on the public site" toggles once loaded. */
  readonly showUnlisted?: boolean;
  /** `null` for the states with no data: loading, the two failed reads and the two
   *  no-entitlement states. */
  readonly world: FixtureWorld | null;
  readonly behaviour?: 'loading' | 'failed' | 'failed-session' | 'noent' | 'noent-connector';
}

const DEFAULT_LIKE = (over: Partial<FixtureWorld>): FixtureWorld => ({ ...SMALL_WORLD, ...over });

export function performanceFixture(state: PerformanceFixtureState): PerformanceFixture {
  switch (state) {
    case 'zero':
      return {
        state,
        label: 'Valid zero (the normal launch state)',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({
          products: SMALL_WORLD.products.map((p) => ({ ...p, weight: 0 })),
          pairs: SMALL_PAIRS.map((p) => ({ ...p, weight: 0 })),
          daily: { profile: [0, 0], product: [0, 0], pair: [0, 0], crawls: [4, 8] },
          suggestions: () => [],
        }),
      };
    case 'first':
      return {
        state,
        label: 'First use: measured for 6 days',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({
          startedAt: '2026-12-04',
          claimedAt: null,
          daily: { profile: [0, 1], product: [0, 3], pair: [0, 1], crawls: [6, 12] },
          suggestions: () => [],
        }),
      };
    case 'small':
      return {
        state,
        label: 'Small sample: counts stay, breakdowns withheld',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({
          daily: { profile: [0, 0], product: [0, 1], pair: [0, 1], crawls: [4, 7] },
          suggestions: () => smallSuggestions().slice(2),
        }),
      };
    case 'loading':
      return {
        state,
        label: 'Loading',
        today: '2026-12-10',
        initialQuery: {},
        world: null,
        behaviour: 'loading',
      };
    case 'failed':
      return {
        state,
        label: 'Failed: the report did not load (a server error)',
        today: '2026-12-10',
        initialQuery: {},
        world: null,
        behaviour: 'failed',
      };
    case 'failed-session':
      return {
        state,
        label: 'Failed: the read was refused, the session may have expired',
        today: '2026-12-10',
        initialQuery: {},
        world: null,
        behaviour: 'failed-session',
      };
    case 'partial':
      return {
        state,
        label: 'Partial failure: crawls did not load',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({ failCrawls: true }),
      };
    case 'degraded':
      return {
        state,
        label: 'Degraded telemetry: three days not fully measured',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({ degraded: ['2026-11-21', '2026-11-22', '2026-11-23'] }),
      };
    case 'search-on':
      return {
        state,
        label: 'Google connected: the newest days are not in yet',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({ search: 'on' }),
      };
    case 'search-compared':
      return {
        state,
        label: 'Google connected: both periods complete, so the totals are compared',
        today: '2026-12-10',
        initialQuery: { from: '2026-11-04', to: '2026-12-03' },
        world: DEFAULT_LIKE({ search: 'on' }),
      };
    case 'search-partial':
      return {
        state,
        label: 'Google connected: collection began inside the period, and two days failed',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({ search: 'partial' }),
      };
    case 'search-waiting':
      return {
        state,
        label: 'Google connected: no day of a short period is in yet',
        today: '2026-12-10',
        initialQuery: { from: '2026-12-09', to: '2026-12-09' },
        world: DEFAULT_LIKE({ search: 'on' }),
      };
    case 'search-empty':
      return {
        state,
        label: 'Google connected: it showed none of the pages',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({ search: 'empty' }),
      };
    case 'search-large':
      return {
        state,
        label: 'Google connected: many pages, ten shown first',
        today: '2026-12-10',
        initialQuery: {},
        world: { ...largeWorld(), search: 'on' },
      };
    case 'search-failed':
      return {
        state,
        label: 'Google figures did not load',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({ search: 'failed' }),
      };
    case 'search-stale':
      return {
        state,
        label: 'Google stale: the last pull is old',
        today: '2026-12-10',
        initialQuery: {},
        world: DEFAULT_LIKE({ search: 'stale' }),
      };
    case 'long':
      return {
        state,
        label: 'Long history: 400 days, custom range',
        today: '2027-09-10',
        initialQuery: { from: '2026-08-06', to: '2027-09-09' },
        world: DEFAULT_LIKE({
          today: '2027-09-10',
          trend: 1.6,
          clicks: 'available',
          search: 'on',
          seam: { day: '2026-11-18', from: 'tc-2026.11.2', to: 'tc-2026.12.1' },
          pairAttributionSince: '2026-10-09',
        }),
      };
    case 'drill':
      return {
        state,
        label: 'One product picked, one integration opened, the chart as a table',
        today: '2026-12-10',
        initialQuery: { product: MODEL.id },
        drill: true,
        world: DEFAULT_LIKE({ clicks: 'available' }),
      };
    case 'large':
      return {
        state,
        label: 'Large vendor: 100 products, 400 integrations',
        today: '2026-12-10',
        initialQuery: {},
        world: largeWorld(),
      };
    case 'large-more':
      return {
        state,
        label: 'Large vendor, "Show 25 more" pressed once on both tables',
        today: '2026-12-10',
        initialQuery: {},
        // The reader's summary always sends 10 rows. This fixture sends 35, the state
        // after one "Show 25 more", so the preview opens on it without a click.
        world: { ...largeWorld(), firstRows: TABLE_FIRST_ROWS + 25 },
      };
    case 'product-selected':
      return {
        state,
        label: 'One product picked: everything narrows except company profile views',
        today: '2026-12-10',
        initialQuery: { product: FIELD.id },
        world: SMALL_WORLD,
      };
    case 'unlisted-none':
      return {
        state,
        label: 'Not on the public site: none, so no toggle',
        today: '2026-12-10',
        initialQuery: {},
        world: SMALL_WORLD,
      };
    case 'unlisted-some':
      return {
        state,
        label: 'Not on the public site: some, toggle off',
        today: '2026-12-10',
        initialQuery: {},
        world: UNLISTED_WORLD,
      };
    case 'unlisted-on':
      return {
        state,
        label: 'Not on the public site: toggle on in both tables',
        today: '2026-12-10',
        initialQuery: {},
        showUnlisted: true,
        world: UNLISTED_WORLD,
      };
    case 'noent':
      return {
        state,
        label: 'No entitlement (vendor mount only)',
        today: '2026-12-10',
        initialQuery: {},
        world: null,
        behaviour: 'noent',
      };
    case 'noent-connector':
      return {
        state,
        label: 'No entitlement, connector-only vendor (vendor mount only)',
        today: '2026-12-10',
        initialQuery: {},
        world: null,
        behaviour: 'noent-connector',
      };
    default:
      return {
        state: 'default',
        label: 'A small vendor, last 30 days, search not connected',
        today: '2026-12-10',
        initialQuery: {},
        world: SMALL_WORLD,
      };
  }
}

/** Build the summary straight from a state, for specs that need a payload without a source. */
export function performanceFixtureResponse(
  state: PerformanceFixtureState,
  mode: FloorMode,
  query?: PerformanceQuery,
): VendorPerformanceResponse {
  const fixture = performanceFixture(state);
  if (!fixture.world) throw new Error(`State ${state} has no payload`);
  return build(fixture.world, query ?? fixture.initialQuery, mode).response;
}

/**
 * A `PerformanceSource` over one fixture state. `delayMs` stands in for the network, so
 * the loading skeleton and the "Show 25 more" busy state can be seen on the preview.
 */
export class FixturePerformanceSource implements PerformanceSource {
  constructor(
    private readonly fixture: PerformanceFixture,
    private readonly mode: FloorMode,
    private readonly delayMs = 0,
  ) {}

  summary(query: PerformanceQuery): Promise<VendorPerformanceResponse> {
    const { world, behaviour } = this.fixture;
    if (behaviour === 'loading') return new Promise<never>(() => undefined);
    if (behaviour === 'failed' || behaviour === 'failed-session') {
      return this.later(() => {
        throw behaviour === 'failed-session'
          ? new PerformanceSessionError()
          : new Error('The summary read failed');
      });
    }
    if (behaviour === 'noent' || behaviour === 'noent-connector') {
      return this.later(() => {
        throw new PerformanceNoEntitlementError(behaviour === 'noent-connector');
      });
    }
    return this.later(() => build(world!, query, this.mode).response);
  }

  table<K extends PerformanceTableKind>(
    kind: K,
    query: PerformanceTableQuery<K>,
  ): Promise<PerformanceTablePages[K]> {
    return this.later(() => {
      const built = build(this.fixture.world!, query, this.mode);
      if (kind === 'search_pages') {
        return this.searchPages(
          built.searchPages,
          query as PerformanceTableQuery<'search_pages'>,
        ) as PerformanceTablePages[K];
      }
      const all: (PerformanceProductRow | PerformancePairRow)[] =
        kind === 'products' ? built.products : built.pairs;
      const q = query.q?.trim().toLowerCase();
      const matched = q ? all.filter((r) => rowName(r).toLowerCase().includes(q)) : all;
      // The reader's paging rule: an unlisted row counts only with activity, and joins the
      // active rows only when asked for (ruled 2026-12-16, P and Q).
      const include = query.unlisted === 'include';
      const active = matched.filter((r) => !isIdle(r) && (include || !r.unlisted));
      const idle = matched.filter((r) => isIdle(r) && !r.unlisted);
      const listed = query.zero === 'only' ? idle : active;
      const sorted = sortRows(kind, listed, query.sort, query.dir ?? defaultTableDir(query.sort));
      return {
        floor_mode: this.mode,
        rows: sorted.slice(query.offset, query.offset + query.limit),
        total: active.length,
        zero_activity: idle.length,
        unlisted: matched.filter((r) => r.unlisted && !isIdle(r)).length,
        offset: query.offset,
        limit: query.limit,
      } as PerformanceTablePages[K];
    });
  }

  private searchPages(
    all: readonly PerformanceSearchPageRow[],
    query: PerformanceTableQuery<'search_pages'>,
  ): PerformanceTablePages['search_pages'] {
    const q = query.q?.trim().toLowerCase();
    const matched = q ? all.filter((r) => searchRowName(r).toLowerCase().includes(q)) : all;
    const listed = matched.filter((r) => query.unlisted === 'include' || !r.unlisted);
    const rows = query.zero === 'only' ? [] : sortSearchRows(listed, query.sort, query.dir);
    return {
      floor_mode: this.mode,
      rows: rows.slice(query.offset, query.offset + query.limit),
      total: listed.length,
      zero_activity: 0,
      unlisted: matched.filter((r) => r.unlisted).length,
      offset: query.offset,
      limit: query.limit,
    };
  }

  exportHref(query: PerformanceExportQuery): string {
    const params = new URLSearchParams();
    if (query.from && query.to) {
      params.set('from', query.from);
      params.set('to', query.to);
    }
    if (query.product) params.set('product', query.product);
    if (query.unlisted === 'include') params.set('unlisted', 'include');
    const qs = params.toString();
    return `/preview/performance/sample.csv${qs ? `?${qs}` : ''}`;
  }

  private later<T>(make: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        try {
          resolve(make());
        } catch (e) {
          reject(e);
        }
      };
      if (this.delayMs > 0) setTimeout(run, this.delayMs);
      else queueMicrotask(run);
    });
  }
}
