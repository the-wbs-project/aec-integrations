/**
 * The Performance report as a CSV file (AECI-940, `docs/VENDOR_PERFORMANCE_SPEC.md` §4.2,
 * served by `GET /api/admin/vendors/:id/performance/export`).
 *
 * **Built from the one reader.** {@link exportVendorPerformanceCsv} calls
 * `readPerformanceReport`, the read behind the summary, and writes its payload and its
 * full tables. So every number in the file is the number the page shows for the same
 * query, and the floor mode decides what a vendor's file holds exactly as it decides
 * what a vendor's page holds. The vendor-mode export exists for the handoff
 * (AECI-2499): it carries the §2.4 floor, the `planSuppression` hidden cells, no source
 * or country total and no "What is in Other" rows.
 *
 * **Shape: one long table.** Every row has the same eight columns
 * ({@link PERFORMANCE_CSV_COLUMNS}), so the file opens in any spreadsheet and filters
 * by `section`:
 *
 *   about       the window, the measurement facts and the scope (§4.2 header block)
 *   note        each caveat: `measure` is the code, `label` the message
 *   definition  the counting rules in plain words (§5.2 item 7)
 *   daily       one row per day per measure, current window and previous (§4.2)
 *   total       each headline figure, current and previous
 *   product     every Products row, rows with no activity included (§4.2, amended)
 *   pair        every Integrations row, both orientations merged
 *               With `unlisted=include`, the rows not on the public site follow, each
 *               with a `public_site` row marked `not_listed` (operator mode adds the
 *               reasons, as `not_listed:retired|vetoed`). Without it they are left out.
 *   crawl       each crawl group, then its named crawlers
 *   other_crawler  operator only: each crawler inside Other
 *   source, country  the floored breakdowns
 *   search      each engine's figures, by day and in total, its coverage, or its
 *               unavailable state
 *   search_page every page Google showed, one row per URL
 *   search_phrase  operator only: the top phrases of each 28-day window. "period" holds
 *               the window's two days
 *
 * **Unknown is not zero (§2.3 rule 7).** A figure the report does not have is an empty
 * `value` with a `marker` saying why: `before_measurement`, `degraded`, `not_collected`,
 * `not_applicable`, `not_measured` (a previous period that was not fully measured),
 * `failed`, `no_impressions` (a search rate with nothing shown), `no_position`, the search day gaps
 * (`waiting`, `missing`, `before_collection`), `hidden` (vendor mode, a floored or complementary cell),
 * `withheld_small_sample` (too few views in the period) or `withheld_small_groups`
 * (withheld to protect small groups). A zero `value` is a measured zero.
 *
 * Cells go through `toCsv` (`@aeci/shared/csv`): the formula-injection guard, then RFC
 * 4180 quoting, CRLF rows. UTF-8, no byte-order mark, like the repo's other CSVs.
 */

import {
  type FloorMode,
  type FlooredBreakdown,
  type PerformanceCount,
  type PerformanceSearchPageRow,
  type PerformanceSeriesEntry,
  type SearchEngineData,
  type SearchFigures,
  type UnlistedMark,
  type UnlistedMode,
  type VendorPerformanceResponse,
  type WithheldCause,
  pairDisplayNames,
} from '@aeci/shared';
import { toCsv, type CsvValue } from '@aeci/shared/csv';
import { compareText } from '@aeci/shared/text-sort';

import type { Db } from '../db/client';
import {
  readPerformanceReport,
  type PerformanceReadInput,
  type PerformanceReport,
  type PerformanceWindowQuery,
} from './vendor-performance';

export const PERFORMANCE_CSV_COLUMNS = [
  'section',
  'period',
  'day',
  'measure',
  'key',
  'label',
  'value',
  'marker',
] as const;

type Row = [
  section: string,
  period: string,
  day: string,
  measure: string,
  key: string,
  label: string,
  value: CsvValue,
  marker: string,
];

const DAILY_MEASURES = ['profile_views', 'product_views', 'pair_views', 'outbound_clicks'] as const;

/** The §5.2 item 7 definitions, in plain words. The floor line depends on the mode. */
function definitions(mode: FloorMode, unlisted: UnlistedMode): [string, string][] {
  return [
    ['days', 'Days are UTC calendar days. Both window dates are included.'],
    [
      'view',
      "A view is one recorded page request by a person. Requests by AEC Integrations staff, the company's own views of its listings and requests classed as automation are left out. The classes are a heuristic judgement.",
    ],
    [
      'pair_view',
      "An integration page view counts once for each of the page's two products, and once in the company total even when the company owns both.",
    ],
    [
      'crawl',
      'A crawl is one request by an automated crawler. It is not indexing, not inclusion in an AI model and not a citation.',
    ],
    [
      'assistant_fetch',
      'An assistant fetch is a crawl an AI assistant made while answering a question someone asked it.',
    ],
    [
      'outbound_clicks',
      'An outbound click is a click from one of these pages to a link that leaves AEC Integrations. Clicks are counted only for visitors who accepted analytics, so the real number is higher. They are collected from outbound_clicks_from. A day not collected is blank and marked not_collected. It is not zero.',
    ],
    [
      'previous',
      'The previous period is the same number of days immediately before the window. It is blank and marked not_measured when part of it was not recorded.',
    ],
    [
      'blank',
      'A blank value with a marker is a figure that could not be measured. It is not zero.',
    ],
    [
      'unlisted',
      unlisted === 'include'
        ? mode === 'vendor'
          ? 'The product and integration rows include those not on the public site that had views, marked not_listed on their public_site row. Only your own products, or integrations you retired or removed yourself, are listed that way. Any other row the public site does not show has no row here. Every view still counts in the totals.'
          : 'The product and integration rows include those not on the public site that had views, marked not_listed on their public_site row with the reasons: retired, vetoed (removed by a company that makes one of its products) or product_hidden (a product taken off the site). Every view still counts in the totals.'
        : 'The product and integration rows list only what the public site shows. A product taken off the site, or an integration that was retired, removed by a company that makes one of its products, or touches a product taken off the site, has no row. Its views still count in the totals, so the rows can add up to less.',
    ],
    [
      'search',
      "Figures Google reports for these pages. impressions counts how often a page was shown in Google's results. ctr is clicks divided by impressions. position is the average place in the results, weighted by impressions, and 1 is the top. Days are Google's, in Pacific time. waiting marks a day Google has not reported or that is not collected yet. missing marks a day whose collection did not finish. Neither is zero. Google and Bing are never added together.",
    ],
    ...(mode === 'operator'
      ? ([
          [
            'search_phrase',
            'Top search phrases over 28-day windows, which start a week apart and overlap, so windows never add up. Google leaves out rare phrases. Operator only: a vendor file has no such rows.',
          ],
        ] satisfies [string, string][])
      : []),
    [
      'claimed_at',
      'Days before claimed_at are the record of the listing before the company claimed it.',
    ],
    [
      'sources_and_countries',
      mode === 'vendor'
        ? 'A source or country marked hidden shows as "Hidden for privacy" on the page. It counts fewer than 5, or is hidden beside one so that at least 2 cells, together counting 5 or more, are hidden. These tables carry no total.'
        : // "Hidden for privacy" is the vendor's wording, ruled 2026-12-16 (ruling O). The
          // operator's own words stay PENDING RULING 2026-12-15 (performance-floor-wording.ts).
          'Exact counts. A marked cell is one a vendor sees as "Hidden for privacy", with no count. below_floor marks a cell that counts fewer than 5. complementary marks a cell of 5 or more hidden so that at least 2 cells, together counting 5 or more, are hidden (rule N, ruled 2026-12-16).',
    ],
  ];
}

function seriesRows(period: string, entries: readonly PerformanceSeriesEntry[]): Row[] {
  const rows: Row[] = [];
  for (const e of entries) {
    for (const measure of DAILY_MEASURES) {
      if ('unavailable' in e) {
        rows.push(['daily', period, e.day, measure, '', '', null, e.reason]);
        continue;
      }
      const v = e[measure];
      const marker =
        v !== null ? '' : measure === 'profile_views' ? 'not_applicable' : 'not_collected';
      rows.push(['daily', period, e.day, measure, '', '', v, marker]);
    }
  }
  return rows;
}

type Total =
  | PerformanceCount
  | { not_applicable: true }
  | { unavailable: 'not_collected' }
  | { unavailable: 'failed' };

function totalRows(measure: string, t: Total): Row[] {
  if ('not_applicable' in t) {
    return ['current', 'previous'].map(
      (p): Row => ['total', p, '', measure, '', '', null, 'not_applicable'],
    );
  }
  if ('unavailable' in t) {
    return ['current', 'previous'].map(
      (p): Row => ['total', p, '', measure, '', '', null, t.unavailable],
    );
  }
  return [
    ['total', 'current', '', measure, '', '', t.current, ''],
    [
      'total',
      'previous',
      '',
      measure,
      '',
      '',
      t.previous,
      t.previous === null ? 'not_measured' : '',
    ],
  ];
}

/** A nullable figure: blank with `marker` when null. */
function fig(
  section: string,
  period: string,
  measure: string,
  key: string,
  label: string,
  v: number | null,
  marker: string,
): Row {
  return [section, period, '', measure, key, label, v, v === null ? marker : ''];
}

/** The marker of a withheld table, one per cause (ruled 2026-12-16). */
function withheldMarker(cause: WithheldCause): string {
  return cause === 'too_few_views' ? 'withheld_small_sample' : 'withheld_small_groups';
}

/** The marker on an unlisted row's `public_site` row: the reasons in operator mode only. */
function unlistedMarker(mark: UnlistedMark): string {
  return 'reasons' in mark ? `not_listed:${mark.reasons.join('|')}` : 'not_listed';
}

function breakdownRows(section: 'source' | 'country', b: FlooredBreakdown): Row[] {
  // Sources count arrivals, countries count every counted view (§2.4 "As built").
  const measure = section === 'source' ? 'arrivals' : 'views';
  if (!('cells' in b)) {
    const marker = b.unavailable === 'failed' ? 'failed' : withheldMarker(b.cause);
    return [[section, 'current', '', measure, '', '', null, marker]];
  }
  const rows: Row[] = b.cells.map((c): Row => {
    if (c.count === null) return [section, 'current', '', measure, c.key, '', null, 'hidden'];
    const marker = c.below_floor ? 'below_floor' : c.complementary ? 'complementary' : '';
    return [section, 'current', '', measure, c.key, '', c.count, marker];
  });
  // Operator mode only: a vendor file carries no total beside floored cells (§2.4).
  if (b.total !== undefined) rows.push([section, 'current', '', 'total', '', '', b.total, '']);
  if (b.small_sample && b.withheld_cause) {
    rows.push([
      section,
      'current',
      '',
      'vendor_view',
      '',
      '',
      null,
      withheldMarker(b.withheld_cause),
    ]);
  }
  return rows;
}

const SEARCH_MEASURES = ['impressions', 'clicks', 'ctr', 'position'] as const;

/** A rate to 4 decimals and a position to 2: more digits would claim precision Google does not. */
function searchValue(f: SearchFigures, measure: (typeof SEARCH_MEASURES)[number]): number | null {
  const v = f[measure];
  if (v === null || measure === 'impressions' || measure === 'clicks') return v;
  const scale = measure === 'ctr' ? 10_000 : 100;
  return Math.round(v * scale) / scale;
}

function searchFigureRows(
  section: string,
  period: string,
  day: string,
  key: string,
  label: string,
  f: SearchFigures,
  marker = '',
): Row[] {
  return SEARCH_MEASURES.map((m): Row => {
    const v = searchValue(f, m);
    // Nothing shown has no rate and no position. Google can also report no position.
    const missing = f.impressions === 0 ? 'no_impressions' : 'no_position';
    return [section, period, day, m, key, label, v, v === null ? missing : marker];
  });
}

/** The label of a search page row: what the page is about. */
function searchPageLabel(row: PerformanceSearchPageRow): string {
  switch (row.entity.type) {
    case 'product':
      return row.entity.product.name;
    case 'vendor':
      return row.entity.vendor.name;
    case 'pair':
      return pairDisplayNames(
        row.entity.products[0].name,
        row.entity.products[1].name,
        compareText,
      ).join(' / ');
  }
}

function searchRows(
  engine: 'google' | 'bing',
  e: SearchEngineData,
  pages: readonly PerformanceSearchPageRow[],
): Row[] {
  const blank = (period: string, marker: string): Row[] =>
    SEARCH_MEASURES.map((m): Row => ['search', period, '', m, engine, '', null, marker]);
  const rows: Row[] = [];
  const stale = e.stale ? 'stale' : '';
  rows.push(
    ...(e.totals
      ? searchFigureRows('search', 'current', '', engine, '', e.totals, stale)
      : blank('current', 'not_measured')),
    ...(e.previous
      ? searchFigureRows('search', 'previous', '', engine, '', e.previous)
      : blank('previous', 'not_measured')),
    ['search', '', '', 'last_pulled_at', engine, e.last_pulled_at, null, stale],
    ['search', '', '', 'stored_from', engine, e.coverage.stored_from, null, ''],
    ['search', '', '', 'newest_day', engine, e.coverage.newest_day, null, ''],
  );
  for (const m of [
    'days_stored',
    'days_waiting',
    'days_missing',
    'days_before_collection',
    'days_truncated',
  ] as const) {
    rows.push(['search', 'current', '', m, engine, '', e.coverage[m], '']);
  }
  for (const d of e.series) {
    if ('unavailable' in d) {
      for (const m of SEARCH_MEASURES) {
        rows.push(['search', 'current', d.day, m, engine, '', null, d.reason]);
      }
    } else {
      rows.push(...searchFigureRows('search', 'current', d.day, engine, '', d));
    }
  }
  for (const p of pages) {
    const label = searchPageLabel(p);
    if (p.unlisted) {
      const marker = unlistedMarker(p.unlisted);
      rows.push(['search_page', 'current', '', 'public_site', p.url, label, null, marker]);
    }
    rows.push(...searchFigureRows('search_page', 'current', '', p.url, label, p));
  }
  // Operator mode only: the vendor payload has no phrases (ruling X).
  if (e.phrases !== undefined) {
    if ('unavailable' in e.phrases) {
      rows.push(['search_phrase', '', '', 'clicks', engine, '', null, 'failed']);
    } else {
      for (const w of e.phrases.windows) {
        for (const p of w.phrases) {
          const period = `${w.from} to ${w.to}`;
          rows.push(
            ['search_phrase', period, '', 'impressions', engine, p.query, p.impressions, ''],
            ['search_phrase', period, '', 'clicks', engine, p.query, p.clicks, ''],
            [
              'search_phrase',
              period,
              '',
              'position',
              engine,
              p.query,
              p.position === null ? null : Math.round(p.position * 100) / 100,
              p.position === null ? 'not_reported' : '',
            ],
          );
        }
      }
    }
  }
  return rows;
}

/**
 * The file for a report. Pure, so the spec can read the rows the page would show.
 * `unlisted` is the query's: the rows not on the public site are written only when asked.
 */
export function buildPerformanceCsv(
  report: PerformanceReport,
  unlisted: UnlistedMode = 'exclude',
): string {
  const r: VendorPerformanceResponse = report.body;
  const keep = (row: { unlisted?: UnlistedMark | undefined }) =>
    row.unlisted === undefined || unlisted === 'include';
  const rows: Row[] = [];
  const about = (measure: string, label: CsvValue, key = '') =>
    rows.push(['about', '', '', measure, key, label === null ? '' : String(label), null, '']);

  about('vendor', report.scope.vendorSlug, report.scope.vendorId);
  about('floor_mode', r.floor_mode);
  about('product', r.scope.product ? r.scope.product.name : 'all products', r.scope.product?.id);
  about('window_from', r.window.from);
  about('window_to', r.window.to);
  about('window_days', r.window.days);
  about('timezone', r.window.timezone);
  about('previous_from', r.window.previous.from);
  about('previous_to', r.window.previous.to);
  about('measured_since', r.measurement.started_at);
  about('earliest_available_day', r.measurement.earliest_available_day);
  about('classifier_version', r.measurement.classifier_version ?? 'none');
  about('claimed_at', r.measurement.claimed_at ?? 'not claimed');
  about('last_refreshed_at', r.measurement.last_refreshed_at);
  about('outbound_clicks', r.measurement.outbound_clicks);
  about('outbound_clicks_from', r.measurement.outbound_clicks_from ?? 'not collected');
  about('unlisted_rows', unlisted === 'include' ? 'included' : 'excluded');

  for (const n of r.notes) rows.push(['note', '', '', n.code, '', n.message, null, '']);
  for (const [term, text] of definitions(r.floor_mode, unlisted)) {
    rows.push(['definition', '', '', term, '', text, null, '']);
  }

  rows.push(...seriesRows('current', r.series), ...seriesRows('previous', r.previous_series));

  for (const key of [
    'profile_views',
    'product_views',
    'pair_views',
    'outbound_clicks',
    'crawls',
    'assistant_fetches',
  ] as const) {
    rows.push(...totalRows(key, r.totals[key]));
  }

  for (const p of report.productRows.filter(keep)) {
    const prev = p.previous;
    const id = p.product.id;
    const name = p.product.name;
    if (p.unlisted) {
      rows.push([
        'product',
        'current',
        '',
        'public_site',
        id,
        name,
        null,
        unlistedMarker(p.unlisted),
      ]);
    }
    rows.push(
      fig('product', 'current', 'views', id, name, p.views, ''),
      fig('product', 'current', 'pair_views', id, name, p.pair_views, ''),
      fig('product', 'current', 'outbound_clicks', id, name, p.outbound_clicks, 'not_collected'),
      fig('product', 'previous', 'views', id, name, prev?.views ?? null, 'not_measured'),
      fig('product', 'previous', 'pair_views', id, name, prev?.pair_views ?? null, 'not_measured'),
      fig(
        'product',
        'previous',
        'outbound_clicks',
        id,
        name,
        prev?.outbound_clicks ?? null,
        prev ? 'not_collected' : 'not_measured',
      ),
    );
  }

  for (const p of report.pairRows.filter(keep)) {
    const label = pairDisplayNames(p.products[0].name, p.products[1].name, compareText).join(' / ');
    const key = p.pair_key;
    if (p.unlisted) {
      rows.push([
        'pair',
        'current',
        '',
        'public_site',
        key,
        label,
        null,
        unlistedMarker(p.unlisted),
      ]);
    }
    for (const period of ['current', 'previous'] as const) {
      const src = period === 'current' ? p : p.previous;
      const missing = period === 'previous' && src === null ? 'not_measured' : null;
      rows.push(
        fig('pair', period, 'views', key, label, src?.views ?? null, missing ?? ''),
        fig('pair', period, 'crawls', key, label, src?.crawls ?? null, missing ?? 'failed'),
        fig(
          'pair',
          period,
          'assistant_fetches',
          key,
          label,
          src?.assistant_fetches ?? null,
          missing ?? 'failed',
        ),
      );
      for (const bucket of ['to_you', 'shared', 'elsewhere'] as const) {
        rows.push(
          fig(
            'pair',
            period,
            `outbound_clicks_${bucket}`,
            key,
            label,
            src?.outbound_clicks?.[bucket] ?? null,
            missing ?? 'not_collected',
          ),
        );
      }
    }
  }

  if ('groups' in r.crawls) {
    for (const g of r.crawls.groups) {
      rows.push(['crawl', 'current', '', 'crawls', g.group, '', g.count, '']);
      for (const c of g.crawlers) {
        rows.push(['crawl', 'current', '', 'crawls', g.group, c.bot_name, c.count, '']);
      }
    }
  } else {
    rows.push(['crawl', 'current', '', 'crawls', '', '', null, 'failed']);
  }
  // Operator mode only: the vendor payload has no `other_crawlers` key (§1.1 point 7).
  if (r.other_crawlers !== undefined) {
    if (Array.isArray(r.other_crawlers)) {
      for (const c of r.other_crawlers) {
        rows.push([
          'other_crawler',
          'current',
          '',
          'crawls',
          'other',
          c.bot_name ?? '',
          c.count,
          '',
        ]);
      }
    } else {
      rows.push(['other_crawler', 'current', '', 'crawls', 'other', '', null, 'failed']);
    }
  }

  rows.push(...breakdownRows('source', r.sources), ...breakdownRows('country', r.countries));

  for (const engine of ['google', 'bing'] as const) {
    const e = r.search[engine];
    if ('unavailable' in e) {
      rows.push(['search', 'current', '', 'impressions', engine, '', null, e.unavailable]);
      continue;
    }
    rows.push(...searchRows(engine, e, report.searchPageRows.filter(keep)));
  }

  return toCsv(PERFORMANCE_CSV_COLUMNS, rows);
}

/** A file name safe in a `Content-Disposition` header: lowercase letters, digits and dashes. */
export function performanceCsvFilename(report: PerformanceReport): string {
  const safe = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'vendor';
  const { window: w, scope } = report.body;
  const product = scope.product ? `-${safe(scope.product.slug)}` : '';
  return `aec-integrations-performance-${safe(report.scope.vendorSlug)}${product}-${w.from}-to-${w.to}.csv`;
}

/**
 * The export: the report read once, written as a file. `mode` is the floor mode, as for
 * the summary. The admin route passes `operator`; the vendor route at the handoff
 * passes `vendor`.
 */
export async function exportVendorPerformanceCsv(
  db: Db,
  input: PerformanceReadInput<PerformanceWindowQuery & { unlisted?: UnlistedMode | undefined }>,
): Promise<{ filename: string; csv: string; report: PerformanceReport }> {
  const report = await readPerformanceReport(db, input);
  return {
    filename: performanceCsvFilename(report),
    csv: buildPerformanceCsv(report, input.query.unlisted ?? 'exclude'),
    report,
  };
}
