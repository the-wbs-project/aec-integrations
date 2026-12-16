/**
 * AECI-940: the pure half of the outbound click export, run against the recorded-shape
 * HogQL answer the script's `--fixture` flag reads. The live PostHog query is not run
 * here: no test holds a PostHog key (ADR 0024).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OUTBOUND_CLICKS_MAX_ROWS_PER_DAY, OutboundClickDayRequestSchema } from '@aeci/shared';
import { describe, expect, it } from 'vitest';

import {
  HOGQL_ROW_LIMIT,
  capDay,
  chunkDays,
  clickTotalsQuery,
  dayTotalsQuery,
  isUtcDay,
  parseClickTotals,
  parseDayTotals,
  parseRawCount,
  queryClickRange,
  rawClickCountQuery,
  shiftUtcDay,
  totalOf,
  utcDaysBetween,
  type HogqlResponse,
} from './outbound-clicks-export';

const FIXTURE = JSON.parse(
  readFileSync(join(__dirname, '../../scripts/fixtures/outbound-clicks-hogql.json'), 'utf8'),
) as HogqlResponse;

const AUTODESK = 'a0000000-0000-4000-8000-000000000001';
const PROCORE = 'a0000000-0000-4000-8000-000000000002';
const REVIT = 'b0000000-0000-4000-8000-000000000001';
const AUTOCAD = 'b0000000-0000-4000-8000-000000000002';

const queryText = (body: object) => (body as { query: { query: string } }).query.query;

describe('day helpers', () => {
  it('shifts and lists UTC days across a month end', () => {
    expect(shiftUtcDay('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftUtcDay('2026-03-01', -1)).toBe('2026-02-28');
    expect(utcDaysBetween('2026-12-30', '2027-01-01')).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
    ]);
  });

  it('chunks a range oldest first, the last chunk cut at the end', () => {
    expect(chunkDays('2026-10-10', '2026-12-15', 31)).toEqual([
      ['2026-10-10', '2026-11-09'],
      ['2026-11-10', '2026-12-10'],
      ['2026-12-11', '2026-12-15'],
    ]);
    expect(chunkDays('2026-12-15', '2026-12-15', 31)).toEqual([['2026-12-15', '2026-12-15']]);
  });

  it('accepts only real calendar days', () => {
    expect(isUtcDay('2026-12-15')).toBe(true);
    expect(isUtcDay('2026-02-30')).toBe(false);
    expect(isUtcDay('2026-11-31')).toBe(false);
    expect(isUtcDay('2026-11-99')).toBe(false);
    expect(isUtcDay('2026-12-15; DROP')).toBe(false);
    expect(isUtcDay('')).toBe(false);
  });
});

describe('clickTotalsQuery', () => {
  const body = clickTotalsQuery('2026-12-10', '2026-12-12') as {
    query: { kind: string; query: string; filters: unknown };
  };

  it('groups inside PostHog over half-open UTC bounds', () => {
    const q = body.query.query;
    expect(body.query.kind).toBe('HogQLQuery');
    expect(q).toContain("toString(toDate(toTimeZone(timestamp, 'UTC'))) AS day");
    expect(q).toContain("timestamp >= toDateTime('2026-12-10T00:00:00.000Z')");
    expect(q).toContain("timestamp < toDateTime('2026-12-13T00:00:00.000Z')");
    expect(q).toContain('count() AS clicks');
    expect(q).toContain(
      'GROUP BY day, source_entity_type, source_entity_id, owner_vendor_id, link_origin, link_purpose',
    );
    expect(q).toContain(`LIMIT ${HOGQL_ROW_LIMIT}`);
  });

  it('keeps production, drops PostHog bots and the internal-user filter (ANALYTICS.md §9)', () => {
    const q = body.query.query;
    expect(q).toContain("event = 'external_link_clicked'");
    expect(q).toContain("properties.$host = 'www.aecintegrations.com'");
    expect(q).toContain("properties.$virt_traffic_type = 'Regular'");
    expect(q).toContain('{filters}');
    expect(body.query.filters).toEqual({ filterTestAccounts: true });
  });

  it('selects no person, session or address column', () => {
    expect(queryText(body)).not.toMatch(/person|distinct_id|session|\$ip|\$current_url/i);
  });

  it('collapses a malformed group into one null bucket inside PostHog', () => {
    const q = body.query.query;
    // Every grouped property is wrapped in the same well-formed test, so a made-up type,
    // id, owner, origin or purpose cannot make a group of its own.
    for (const col of [
      'source_entity_type',
      'source_entity_id',
      'owner_vendor_id',
      'link_origin',
      'link_purpose',
    ]) {
      expect(q, col).toMatch(new RegExp(`if\\(.*match\\(.*, NULL\\) AS ${col},`));
    }
    expect(q).toContain("IN ('product', 'vendor', 'pair')");
    expect(q).toContain("IN ('vendor', 'aeci')");
  });

  it('builds a per-day total query with the same filters and no property column', () => {
    const q = queryText(dayTotalsQuery('2026-12-10', '2026-12-12'));
    expect(q).toContain("properties.$virt_traffic_type = 'Regular'");
    expect(q).toContain('{filters}');
    expect(q).toContain('GROUP BY day');
    expect(q).not.toContain('source_entity_id');
  });

  it('builds a guard query with only the event and host terms', () => {
    const q = queryText(rawClickCountQuery('2026-12-10', '2026-12-12'));
    expect(q).toContain("event = 'external_link_clicked'");
    expect(q).toContain("properties.$host = 'www.aecintegrations.com'");
    expect(q).not.toContain('$virt_traffic_type');
    expect(q).not.toContain('{filters}');
  });
});

describe('parseClickTotals on the recorded fixture', () => {
  const parsed = parseClickTotals(FIXTURE, '2026-12-10', '2026-12-12');
  const day = (d: string) => parsed.days.find((x) => x.day === d)!;

  it('returns every day of the range, the empty one included', () => {
    expect(parsed.days.map((d) => d.day)).toEqual(['2026-12-10', '2026-12-11', '2026-12-12']);
    expect(day('2026-12-12')).toEqual({
      day: '2026-12-12',
      rows: [],
      unattributed: 0,
      truncated: false,
    });
    expect(parsed.outOfRange).toBe(0);
    expect(parsed.resultRows).toBe(10);
  });

  it('sums the two orientations of a pair and an owner in upper case into one row', () => {
    const rows = day('2026-12-10').rows;
    expect(rows).toHaveLength(4);
    expect(rows).toContainEqual({
      source_entity_type: 'pair',
      source_entity_id: `${REVIT}:${AUTOCAD}`,
      owner_vendor_id: AUTODESK,
      link_origin: 'vendor',
      link_purpose: 'docs',
      clicks: 4,
    });
    expect(rows).toContainEqual(
      expect.objectContaining({ owner_vendor_id: PROCORE, link_origin: 'aeci', clicks: 2 }),
    );
  });

  it('counts a group without usable ownership properties as unattributed, never guessed', () => {
    // 2026-12-10: one pre-AECI-933 group of 4. 2026-12-11: an unknown entity type and
    // an unknown origin, one click each.
    expect(day('2026-12-10').unattributed).toBe(4);
    expect(day('2026-12-11').unattributed).toBe(2);
    expect(day('2026-12-11').rows).toEqual([
      expect.objectContaining({ source_entity_id: REVIT, clicks: 2 }),
      expect.objectContaining({ source_entity_id: AUTOCAD, owner_vendor_id: null, clicks: 1 }),
    ]);
  });

  it('loses no click: attributed plus unattributed is every click in the answer', () => {
    const inAnswer = (FIXTURE.results as unknown[][]).reduce((a, r) => a + Number(r[6]), 0);
    expect(totalOf(parsed)).toBe(inAnswer);
    expect(inAnswer).toBe(21);
  });

  it('produces payloads the ingest route accepts', () => {
    for (const d of parsed.days) {
      expect(
        OutboundClickDayRequestSchema.safeParse({ ...d, source: 'manual' }).success,
        d.day,
      ).toBe(true);
    }
  });

  it('reports rows outside the range instead of storing them', () => {
    const narrow = parseClickTotals(FIXTURE, '2026-12-11', '2026-12-11');
    expect(narrow.days.map((d) => d.day)).toEqual(['2026-12-11']);
    expect(narrow.outOfRange).toBe(6);
  });

  it('reads columns by name, not position', () => {
    const order = [6, 0, 1, 2, 3, 4, 5];
    const shuffled = {
      columns: order.map((i) => (FIXTURE.columns as string[])[i]),
      results: (FIXTURE.results as unknown[][]).map((r) => order.map((i) => r[i])),
    };
    expect(parseClickTotals(shuffled, '2026-12-10', '2026-12-12')).toEqual(parsed);
  });

  it('throws on an answer without a column or a count', () => {
    expect(() => parseClickTotals({ results: [] }, '2026-12-10', '2026-12-10')).toThrow(
      'results and columns',
    );
    expect(() =>
      parseClickTotals({ columns: ['day'], results: [] }, '2026-12-10', '2026-12-10'),
    ).toThrow('"source_entity_type"');
    const bad = {
      columns: FIXTURE.columns,
      results: [['2026-12-10', 'product', REVIT, AUTODESK, 'vendor', 'website', 'many']],
    };
    expect(() => parseClickTotals(bad, '2026-12-10', '2026-12-10')).toThrow('Not a count');
  });
});

const COLUMNS = FIXTURE.columns as string[];

/** A grouped answer row for one product page, with a distinct made-up owner per `i`. */
const forged = (day: string, i: number, clicks = 1): unknown[] => [
  day,
  'product',
  REVIT,
  `e0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  'vendor',
  'website',
  clicks,
];

describe('a day with more groups than the row cap (security review B)', () => {
  it('keeps the largest rows, folds the rest into unattributed, and marks it truncated', () => {
    const n = OUTBOUND_CLICKS_MAX_ROWS_PER_DAY + 1;
    const results = Array.from({ length: n }, (_, i) => forged('2026-12-15', i, i === 0 ? 9 : 1));
    results.push(forged('2026-12-14', 0, 3));
    const parsed = parseClickTotals({ columns: COLUMNS, results }, '2026-12-14', '2026-12-15');
    const flooded = parsed.days.find((d) => d.day === '2026-12-15')!;
    expect(flooded.rows).toHaveLength(OUTBOUND_CLICKS_MAX_ROWS_PER_DAY);
    expect(flooded.rows[0]!.clicks).toBe(9);
    expect(flooded.unattributed).toBe(1);
    expect(flooded.truncated).toBe(true);
    // No click is lost, and the route accepts the payload.
    expect(totalOf(parsed)).toBe(9 + (n - 1) + 3);
    expect(OutboundClickDayRequestSchema.safeParse({ ...flooded, source: 'daily' }).success).toBe(
      true,
    );
    // The other day is untouched.
    expect(parsed.days.find((d) => d.day === '2026-12-14')).toMatchObject({
      unattributed: 0,
      truncated: false,
    });
  });

  it('leaves a day at the cap alone', () => {
    const d = {
      day: '2026-12-15',
      rows: [{ ...parseClickTotals(FIXTURE, '2026-12-10', '2026-12-10').days[0]!.rows[0]! }],
      unattributed: 2,
      truncated: false,
    };
    expect(capDay(d, 1)).toBe(d);
    expect(capDay({ ...d, rows: [...d.rows, { ...d.rows[0]!, clicks: 7 }] }, 1)).toMatchObject({
      rows: [expect.objectContaining({ clicks: 7 })],
      unattributed: 2 + d.rows[0]!.clicks,
      truncated: true,
    });
  });
});

describe('queryClickRange: a day that hits the HogQL row limit (security review A)', () => {
  /**
   * A fake PostHog. The grouped query answers with HOGQL_ROW_LIMIT rows whenever its range
   * includes the flooded day (as a real answer cut at LIMIT would), else the normal rows.
   */
  function fakePostHog(flooded: string, floodedTotal: number) {
    const asked: string[] = [];
    const ask = async (body: object): Promise<HogqlResponse> => {
      const q = queryText(body);
      const [, from, to] =
        /timestamp >= toDateTime\('(.{10}).*timestamp < toDateTime\('(.{10})/s.exec(q)!;
      const days = utcDaysBetween(from!, shiftUtcDay(to!, -1));
      asked.push(`${q.includes('GROUP BY day\n') ? 'days' : 'groups'} ${from}..${days.at(-1)}`);
      if (q.includes('GROUP BY day\n')) {
        return {
          columns: ['day', 'clicks'],
          results: days.map((d) => [d, d === flooded ? floodedTotal : 2]),
        };
      }
      if (days.includes(flooded)) {
        return {
          columns: COLUMNS,
          results: Array.from({ length: HOGQL_ROW_LIMIT }, (_, i) => forged(flooded, i)),
        };
      }
      return { columns: COLUMNS, results: days.map((d) => forged(d, 0, 2)) };
    };
    return { ask, asked };
  }

  it('splits the range, cuts only the flooded day, and does not throw', async () => {
    const { ask, asked } = fakePostHog('2026-12-12', 80_000);
    const lines: string[] = [];
    const parts = await queryClickRange(ask, '2026-12-10', '2026-12-15', (l) => lines.push(l));
    const days = parts.flatMap((p) => p.days);
    expect(days.map((d) => d.day)).toEqual(utcDaysBetween('2026-12-10', '2026-12-15'));

    const hit = days.find((d) => d.day === '2026-12-12')!;
    expect(hit.truncated).toBe(true);
    expect(hit.rows).toHaveLength(OUTBOUND_CLICKS_MAX_ROWS_PER_DAY);
    // The day's count comes from the per-day total: kept rows plus unattributed.
    expect(hit.rows.reduce((a, r) => a + r.clicks, 0) + hit.unattributed).toBe(80_000);
    expect(OutboundClickDayRequestSchema.safeParse({ ...hit, source: 'daily' }).success).toBe(true);

    for (const d of days.filter((x) => x.day !== '2026-12-12')) {
      expect(d, d.day).toMatchObject({ unattributed: 0, truncated: false });
      expect(d.rows, d.day).toHaveLength(1);
    }
    expect(lines.filter((l) => l.startsWith('::warning::'))).toEqual([
      expect.stringContaining('2026-12-12 returned 50000 groups'),
    ]);
    // Only the one-day range asks for the per-day totals.
    expect(asked.filter((a) => a.startsWith('days'))).toEqual(['days 2026-12-12..2026-12-12']);
  });

  it('asks once when no answer hits the limit', async () => {
    const { ask, asked } = fakePostHog('2026-12-31', 0);
    const parts = await queryClickRange(ask, '2026-12-10', '2026-12-12');
    expect(parts).toHaveLength(1);
    expect(asked).toEqual(['groups 2026-12-10..2026-12-12']);
  });
});

describe('a summed row past the per-row bound', () => {
  it('keeps the row at the bound and counts the excess as unattributed', () => {
    const half = 600_000;
    const results = [
      ['2026-12-15', 'pair', `${REVIT}:${AUTOCAD}`, AUTODESK, 'vendor', 'docs', half],
      ['2026-12-15', 'pair', `${AUTOCAD}:${REVIT}`, AUTODESK, 'vendor', 'docs', half],
    ];
    const [d] = parseClickTotals({ columns: COLUMNS, results }, '2026-12-15', '2026-12-15').days;
    expect(d!.rows).toEqual([expect.objectContaining({ clicks: 1_000_000 })]);
    expect(d!.unattributed).toBe(2 * half - 1_000_000);
    expect(OutboundClickDayRequestSchema.safeParse({ ...d, source: 'daily' }).success).toBe(true);
  });
});

describe('parseDayTotals', () => {
  it('reads day to clicks, and refuses a non-count', () => {
    expect([
      ...parseDayTotals({ columns: ['day', 'clicks'], results: [['2026-12-15', 4]] }),
    ]).toEqual([['2026-12-15', 4]]);
    expect(() => parseDayTotals({ columns: ['day'], results: [] })).toThrow('day or clicks');
    expect(() =>
      parseDayTotals({ columns: ['day', 'clicks'], results: [['2026-12-15', -1]] }),
    ).toThrow('Not a count');
  });
});

describe('parseRawCount', () => {
  it('reads the single count, and refuses anything else', () => {
    expect(parseRawCount({ columns: ['clicks'], results: [[57]] })).toBe(57);
    expect(() => parseRawCount({ results: [] })).toThrow('without a count');
    expect(() => parseRawCount(FIXTURE)).toThrow('without a count');
  });
});
