import type {
  PerformanceCount,
  PerformanceTotals,
  VendorPerformanceResponse,
} from '@aeci/shared/api/vendor-performance';
import { DEFAULT_WINDOW_DAYS, WINDOW_PRESET_DAYS } from '@aeci/shared/api/vendor-performance-rules';

import type { PerformanceQuery } from './performance-source';

/**
 * Pure helpers for the Performance page (AECI-941): UTC day arithmetic, the period
 * presets, the previous-period change and the zero test. No Angular, so the unit
 * specs run them without a TestBed.
 */

const DAY_MS = 86_400_000;

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** `day` plus `n` whole UTC days. */
export function addDays(day: string, n: number): string {
  return new Date(dayMs(day) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Whole UTC days from `from` to `to`, both inclusive. */
export function spanDays(from: string, to: string): number {
  return Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;
}

/** A period choice: one of the presets, or a custom range. */
export type PerformancePeriod = (typeof WINDOW_PRESET_DAYS)[number] | 'custom';

/** The last `days` complete UTC days: they end yesterday, never today (§5.2 item 1). */
export function presetWindow(days: number, today: string): { from: string; to: string } {
  const to = addDays(today, -1);
  return { from: addDays(to, -(days - 1)), to };
}

/** Which period control a query matches. No dates is the 30-day default. */
export function periodOf(query: PerformanceQuery, today: string): PerformancePeriod {
  if (!query.from || !query.to) return DEFAULT_WINDOW_DAYS as PerformancePeriod;
  if (query.to !== addDays(today, -1)) return 'custom';
  const days = spanDays(query.from, query.to);
  return (WINDOW_PRESET_DAYS as readonly number[]).includes(days)
    ? (days as PerformancePeriod)
    : 'custom';
}

/** The query for a preset. The default preset sends no dates, so its URL stays bare. */
export function queryForPeriod(
  query: PerformanceQuery,
  days: number,
  today: string,
): PerformanceQuery {
  const rest: PerformanceQuery = query.product ? { product: query.product } : {};
  if (days === DEFAULT_WINDOW_DAYS) return rest;
  return { ...rest, ...presetWindow(days, today) };
}

/** A query without its unset keys, so two equal queries compare equal. */
export function cleanQuery(query: PerformanceQuery): PerformanceQuery {
  const out: { from?: string; to?: string; product?: string } = {};
  if (query.from && query.to) {
    out.from = query.from;
    out.to = query.to;
  }
  if (query.product) out.product = query.product;
  return out;
}

export function sameQuery(a: PerformanceQuery, b: PerformanceQuery): boolean {
  return a.from === b.from && a.to === b.to && a.product === b.product;
}

/**
 * The previous-period change (§2.3 rule 8), as absolute counts. `null` when there is no
 * previous figure to compare with. Never a percentage.
 */
export type PerformanceChange =
  | { readonly kind: 'more' | 'fewer'; readonly diff: number }
  | { readonly kind: 'same' }
  | { readonly kind: 'none' };

export function changeOf(current: number, previous: number | null): PerformanceChange | null {
  if (previous === null) return null;
  if (current === 0 && previous === 0) return { kind: 'none' };
  const diff = current - previous;
  if (diff === 0) return { kind: 'same' };
  return { kind: diff > 0 ? 'more' : 'fewer', diff: Math.abs(diff) };
}

/** A headline figure, or null when it is not applicable or not collected. */
export function countOf(
  value: PerformanceTotals[keyof PerformanceTotals],
): PerformanceCount | null {
  return 'current' in value ? value : null;
}

/**
 * Valid zero (§5.3): the report measured the window and found no views by people and
 * no clicks. Crawls do not count: they still show. This is the normal launch state.
 */
export function isZeroActivity(totals: PerformanceTotals): boolean {
  const profile = countOf(totals.profile_views)?.current ?? 0;
  const clicks = countOf(totals.outbound_clicks)?.current ?? 0;
  return profile + totals.product_views.current + totals.pair_views.current + clicks === 0;
}

/** First use (§5.3): measurement began inside the window, so the report is not yet whole. */
export function isFirstUse(report: VendorPerformanceResponse): boolean {
  return report.measurement.started_at > report.window.from;
}

/** The day the first complete default-length report exists. */
export function firstFullReportDay(startedAt: string): string {
  return addDays(startedAt, DEFAULT_WINDOW_DAYS);
}

/** "Nov 10" or "Nov 10, 2026", read as a UTC day. */
export function formatDay(day: string, locale: string, withYear = false): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  }).format(new Date(dayMs(day)));
}

/** "Dec 10, 2026, 00:52 UTC". */
export function formatInstant(iso: string, locale: string): string {
  const text = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(new Date(iso));
  return `${text} UTC`;
}

export function formatCount(n: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(n);
}

/** A rate as a percentage with one decimal: "4.2%". */
export function formatPercent(rate: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: 'percent',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(rate);
}

/** An average search position with one decimal: "8.4". 1 is the top. */
export function formatPosition(position: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(position);
}
