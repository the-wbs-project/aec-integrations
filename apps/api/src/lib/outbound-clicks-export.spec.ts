/**
 * AECI-940: the pure half of the outbound click export, run against the recorded-shape
 * HogQL answer the script's `--fixture` flag reads. The live PostHog query is not run
 * here: no test holds a PostHog key (ADR 0024).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OutboundClickDayRequestSchema } from '@aeci/shared';
import { describe, expect, it } from 'vitest';

import {
  HOGQL_ROW_LIMIT,
  chunkDays,
  clickTotalsQuery,
  isUtcDay,
  parseClickTotals,
  parseRawCount,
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
    expect(day('2026-12-12')).toEqual({ day: '2026-12-12', rows: [], unattributed: 0 });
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

describe('parseRawCount', () => {
  it('reads the single count, and refuses anything else', () => {
    expect(parseRawCount({ columns: ['clicks'], results: [[57]] })).toBe(57);
    expect(() => parseRawCount({ results: [] })).toThrow('without a count');
    expect(() => parseRawCount(FIXTURE)).toThrow('without a count');
  });
});
