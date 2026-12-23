import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  addBusinessDays,
  businessWindowEnd,
  isBusinessDay,
  newYorkDayStart,
} from './business-days';
import { fieldHideDues, receivedInstant } from './field-hide-dues';

const date = (s: string) => new Date(`${s}T00:00:00.000Z`);
const key = (d: Date) => d.toISOString().slice(0, 10);
const DAY = 86_400_000;

describe('isBusinessDay', () => {
  it('excludes weekends', () => {
    expect(isBusinessDay(date('2026-11-07'))).toBe(false);
    expect(isBusinessDay(date('2026-11-08'))).toBe(false);
    expect(isBusinessDay(date('2026-11-09'))).toBe(true);
  });

  it.each([
    ['2026-01-01', 'New Year'],
    ['2026-01-19', 'MLK'],
    ['2026-02-16', 'Washington'],
    ['2026-05-25', 'Memorial'],
    ['2026-06-19', 'Juneteenth'],
    ['2026-07-03', 'Independence observed on Friday'],
    ['2026-09-07', 'Labor'],
    ['2026-10-12', 'Columbus'],
    ['2026-11-11', 'Veterans'],
    ['2026-11-26', 'Thanksgiving'],
    ['2026-12-25', 'Christmas'],
    ['2027-12-31', "New Year's Day 2028 observed on the Friday before"],
    ['2028-07-04', 'plain Tuesday holiday'],
  ])('excludes %s (%s)', (d) => {
    expect(isBusinessDay(date(d))).toBe(false);
  });

  it('counts the day after Thanksgiving: it is not a federal holiday', () => {
    expect(isBusinessDay(date('2026-11-27'))).toBe(true);
  });
});

describe('addBusinessDays', () => {
  it('does not count the start day', () => {
    // Monday 2026-11-02 at noon New York: 7 business days end Wednesday the 12th, because
    // Wednesday the 11th is Veterans Day.
    expect(key(addBusinessDays(new Date('2026-11-02T17:00:00Z'), 7))).toBe('2026-11-12');
  });

  it('skips a weekend when the notice goes on a Friday', () => {
    expect(key(addBusinessDays(new Date('2026-08-07T17:00:00Z'), 7))).toBe('2026-08-18');
  });

  it('uses the New York date: 11 pm Sunday New York is still Sunday', () => {
    // 2026-08-10T03:00Z is 11 pm on Sunday the 9th in New York.
    expect(key(addBusinessDays(new Date('2026-08-10T03:00:00Z'), 1))).toBe('2026-08-10');
  });

  it('stacks two stages to 14 business days', () => {
    const stage1 = addBusinessDays(new Date('2026-08-03T17:00:00Z'), 7);
    expect(key(stage1)).toBe('2026-08-12');
    expect(key(addBusinessDays(new Date(`${key(stage1)}T17:00:00Z`), 7))).toBe('2026-08-21');
  });
});

describe('newYorkDayStart', () => {
  it('is midnight EST, 05:00 UTC, in winter', () => {
    expect(newYorkDayStart('2026-12-03')).toBe('2026-12-03T05:00:00.000Z');
  });

  it('is midnight EDT, 04:00 UTC, in summer', () => {
    expect(newYorkDayStart('2027-06-11')).toBe('2027-06-11T04:00:00.000Z');
  });

  it('takes a UTC-midnight date as well as a bare date', () => {
    expect(newYorkDayStart(date('2027-06-11'))).toBe('2027-06-11T04:00:00.000Z');
  });

  it('follows the day the clocks change, which starts before the 2 am switch', () => {
    expect(newYorkDayStart('2027-03-14')).toBe('2027-03-14T05:00:00.000Z');
    expect(newYorkDayStart('2027-03-15')).toBe('2027-03-15T04:00:00.000Z');
    expect(newYorkDayStart('2026-11-01')).toBe('2026-11-01T04:00:00.000Z');
    expect(newYorkDayStart('2026-11-02')).toBe('2026-11-02T05:00:00.000Z');
  });
});

describe('businessWindowEnd', () => {
  it('ends at midnight EDT, 04:00 UTC, not 05:00', () => {
    const end = businessWindowEnd('2026-08-03T17:00:00.000Z', 7);
    // Last day Wednesday 2026-08-12. Its end is midnight starting the 13th, New York.
    expect(end).toBe('2026-08-13T04:00:00.000Z');
    // 11:59 pm on the last day, EDT, is before the end. Midnight is not.
    expect(Date.parse('2026-08-13T03:59:00Z')).toBeLessThan(Date.parse(end));
  });

  it('ends at midnight EST, 05:00 UTC, unchanged from the old fixed rule', () => {
    // Monday 2026-11-30, 2 business days: last day Wednesday 2 December.
    expect(businessWindowEnd('2026-11-30T15:00:00.000Z', 2)).toBe('2026-12-03T05:00:00.000Z');
  });

  it('crosses the March switch: opened in EST, ends in EDT', () => {
    // Thursday 2027-03-11. Day 1 Fri 12th, then Mon 15th to Thu 18th: last day the 18th.
    expect(businessWindowEnd('2027-03-11T15:00:00.000Z', 5)).toBe('2027-03-19T04:00:00.000Z');
  });

  it('crosses the November switch: opened in EDT, ends in EST', () => {
    // Thursday 2026-10-29. Day 1 Fri 30th, then Mon 2 Nov to Thu 5th: last day the 5th.
    expect(businessWindowEnd('2026-10-29T15:00:00.000Z', 5)).toBe('2026-11-06T05:00:00.000Z');
  });

  it('ends on the switch weekend at the right offset', () => {
    // Friday 2027-03-05 + 5: last day Friday 12th, so it ends at the start of Saturday
    // 13th, still EST. The clocks change on Sunday the 14th.
    expect(businessWindowEnd('2027-03-05T15:00:00.000Z', 5)).toBe('2027-03-13T05:00:00.000Z');
    // Friday 2026-10-23 + 5: last day Friday 30th, end Saturday 31st, still EDT.
    expect(businessWindowEnd('2026-10-23T15:00:00.000Z', 5)).toBe('2026-10-31T04:00:00.000Z');
  });

  it('skips an observed holiday', () => {
    // Independence Day 2026 falls on Saturday and is observed on Friday 3 July.
    // Wednesday 1 July + 2: day 1 Thu 2nd, Fri 3rd skipped, day 2 Mon 6th.
    expect(businessWindowEnd('2026-07-01T15:00:00.000Z', 2)).toBe('2026-07-07T04:00:00.000Z');
  });

  it("skips New Year's Day observed in the prior year", () => {
    // 1 January 2028 is a Saturday, observed on Friday 31 December 2027.
    // Thursday 30 December + 1: Fri 31st skipped, day 1 Mon 3 January 2028.
    expect(businessWindowEnd('2027-12-30T15:00:00.000Z', 1)).toBe('2028-01-04T05:00:00.000Z');
  });

  it('counts from the New York date: 11 pm Sunday EDT is still Sunday', () => {
    // 2026-08-10T03:00Z is 11 pm on Sunday the 9th. Day 1 is Monday the 10th.
    expect(businessWindowEnd('2026-08-10T03:00:00.000Z', 1)).toBe('2026-08-11T04:00:00.000Z');
  });

  it('is never earlier than the end of the last day, and never more than an instant past it', () => {
    // Every start in 2027, both switches included: the end is the first instant whose
    // New York date is the day after the last day, so 1 ms before it is still the last day.
    const nyDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    for (let t = Date.parse('2027-01-01T15:00:00Z'); t < Date.parse('2028-01-01'); t += DAY) {
      for (const days of [2, 14]) {
        const lastDay = key(addBusinessDays(new Date(t), days));
        const end = Date.parse(businessWindowEnd(new Date(t).toISOString(), days));
        expect(nyDate.format(new Date(end - 1))).toBe(lastDay);
        expect(nyDate.format(new Date(end))).toBe(key(new Date(Date.parse(lastDay) + DAY)));
      }
    }
  });
});

describe('a bare-date received_at', () => {
  it('reads as the start of that New York day', () => {
    expect(receivedInstant('2026-11-06')).toBe('2026-11-06T05:00:00.000Z');
    expect(receivedInstant('2027-06-11')).toBe('2027-06-11T04:00:00.000Z');
  });

  it('passes an instant through', () => {
    expect(receivedInstant('2026-11-06T18:30:00.000Z')).toBe('2026-11-06T18:30:00.000Z');
  });

  it('gives the same dues as the old noon-Eastern reading, every day of 2027', () => {
    // The old code read a bare date as 17:00 UTC. The start day never counts, so only
    // the New York date matters, and both readings fall on the same one.
    for (let t = Date.parse('2027-01-01'); t < Date.parse('2028-01-01'); t += DAY) {
      const bare = key(new Date(t));
      const dues = fieldHideDues(bare);
      const noon = `${bare}T17:00:00.000Z`;
      expect(dues).toEqual({
        hideDue: businessWindowEnd(noon, 2),
        decideDue: businessWindowEnd(noon, 5),
      });
    }
  });
});

describe('the API Worker turns Temporal and nodejs_compat on in every block', () => {
  const raw = readFileSync(join(process.cwd(), 'wrangler.jsonc'), 'utf8');
  type Block = { compatibility_date?: string; compatibility_flags?: string[] };
  const config = JSON.parse(
    raw
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,(\s*[}\]])/g, '$1'),
  ) as Block & { env: Record<string, Block> };

  it('local (top level), on the 2026-07-10 compatibility date', () => {
    expect(config.compatibility_flags).toContain('temporal');
    // AECI-2620: the `pg` driver needs `nodejs_compat` in every block.
    expect(config.compatibility_flags).toContain('nodejs_compat');
    expect(config.compatibility_date).toBe('2026-07-10');
  });

  it.each(['staging', 'demo', 'production'])('%s', (env) => {
    expect(config.env[env]?.compatibility_flags).toContain('temporal');
    expect(config.env[env]?.compatibility_flags).toContain('nodejs_compat');
  });
});
