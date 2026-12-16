/**
 * The pure half of the daily outbound-click export (AECI-940,
 * `VENDOR_PERFORMANCE_SPEC.md` §3.8). `apps/api/scripts/outbound-clicks-export.ts` runs
 * it on a GitHub-hosted runner; it lives under `src/` so the unit lane tests it against
 * a recorded PostHog response (`outbound-clicks-export.spec.ts`).
 *
 * ─── The query ───────────────────────────────────────────────────────────────
 *
 * One HogQL query per chunk of days, against the production project. It groups inside
 * PostHog, so the answer is daily totals: no person, session, IP or event row leaves
 * PostHog. It keeps the events the funnel tiles keep (`ANALYTICS.md` §9):
 *
 * - `event = 'external_link_clicked'`, the one outbound-click event (§4).
 * - `properties.$host = 'www.aecintegrations.com'`: production pages only. Project
 *   354071 held mixed tiers before AECI-640, and a local run reports `localhost`.
 * - `properties.$virt_traffic_type = 'Regular'`: PostHog's own bot verdict, the filter
 *   the retired browser-starts read used in production. It narrows the population; it
 *   is not our traffic classifier, and it never makes the result a human count.
 * - `{filters}` with `filterTestAccounts: true`: the project's internal-user filter
 *   (person `is_internal` not set, `$host` not local), which a HogQL read only gets
 *   through this placeholder. It removes the operator from 2026-09-23 on.
 *
 * A second query counts the same events with only the event and host terms. It exists
 * to catch a filter that silently removes everything: if PostHog has clicks and the
 * filtered query returns none, the run fails red rather than storing zeros.
 *
 * Days are UTC: `toTimeZone(timestamp, 'UTC')`, whatever the project's timezone.
 *
 * ─── What a total means ──────────────────────────────────────────────────────
 *
 * Clicks by visitors who accepted analytics. A visitor who declined, or whose browser
 * sends Do Not Track or Global Privacy Control, sends no event, so the count is lower
 * than the real number by design. A vendor's own staff clicking their own links are
 * not removed (PostHog has no owner-visit flag). Our counted views use our own classes
 * and include every visitor, so clicks are never divided by views.
 */

import { OutboundClickRowSchema, outboundClickRowKey, type OutboundClickRow } from '@aeci/shared';

/** The production host the export counts. */
export const OUTBOUND_CLICKS_HOST = 'www.aecintegrations.com';

/** Rows one query may return. HogQL's own ceiling is 50,000; a full answer is split. */
export const HOGQL_ROW_LIMIT = 50_000;

/** Days one query covers before the row limit forces a split. */
export const EXPORT_CHUNK_DAYS = 31;

/** Days the scheduled run re-pulls, ending yesterday: late events land in PostHog
 *  for a day or two after the click (`ANALYTICS.md` §5, client batching and retries). */
export const TRAILING_DAYS = 7;

/**
 * The raw-count guard fires only above this many unfiltered clicks in a run's range.
 * Below it, a range where every click was the operator's or a bot's is plausible.
 */
export const RAW_GUARD_MIN_CLICKS = 20;

const DAY_MS = 86_400_000;

export function shiftUtcDay(day: string, delta: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

/** Every day from `from` to `to`, both inclusive. */
export function utcDaysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = shiftUtcDay(d, 1)) out.push(d);
  return out;
}

/** `from` to `to` in chunks of at most `size` days, oldest first. */
export function chunkDays(from: string, to: string, size: number): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let start = from; start <= to; start = shiftUtcDay(start, size)) {
    const end = shiftUtcDay(start, size - 1);
    out.push([start, end < to ? end : to]);
  }
  return out;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A `YYYY-MM-DD` that is a real calendar day. */
export function isUtcDay(value: string): boolean {
  if (!DAY_RE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

/** The HogQL request body for `[from, to]`, both inclusive UTC days. */
export function clickTotalsQuery(from: string, to: string): object {
  const start = `${from}T00:00:00.000Z`;
  const end = `${shiftUtcDay(to, 1)}T00:00:00.000Z`;
  return {
    name: 'aeci-outbound-clicks-export',
    query: {
      kind: 'HogQLQuery',
      query: [
        'SELECT',
        "    toString(toDate(toTimeZone(timestamp, 'UTC'))) AS day,",
        '    properties.source_entity_type AS source_entity_type,',
        '    properties.source_entity_id AS source_entity_id,',
        '    properties.owner_vendor_id AS owner_vendor_id,',
        '    properties.link_origin AS link_origin,',
        '    properties.link_purpose AS link_purpose,',
        '    count() AS clicks',
        'FROM events',
        "WHERE event = 'external_link_clicked'",
        `    AND timestamp >= toDateTime('${start}')`,
        `    AND timestamp < toDateTime('${end}')`,
        `    AND properties.$host = '${OUTBOUND_CLICKS_HOST}'`,
        "    AND properties.$virt_traffic_type = 'Regular'",
        '    AND {filters}',
        'GROUP BY day, source_entity_type, source_entity_id, owner_vendor_id, link_origin, link_purpose',
        'ORDER BY day ASC, clicks DESC',
        `LIMIT ${HOGQL_ROW_LIMIT}`,
      ].join('\n'),
      filters: { filterTestAccounts: true },
    },
  };
}

/** The guard query: the same events, only the event and host terms. */
export function rawClickCountQuery(from: string, to: string): object {
  const start = `${from}T00:00:00.000Z`;
  const end = `${shiftUtcDay(to, 1)}T00:00:00.000Z`;
  return {
    name: 'aeci-outbound-clicks-export-raw',
    query: {
      kind: 'HogQLQuery',
      query: [
        'SELECT count() AS clicks',
        'FROM events',
        "WHERE event = 'external_link_clicked'",
        `    AND timestamp >= toDateTime('${start}')`,
        `    AND timestamp < toDateTime('${end}')`,
        `    AND properties.$host = '${OUTBOUND_CLICKS_HOST}'`,
      ].join('\n'),
    },
  };
}

/** A HogQL answer: `columns` names each position of a `results` row. */
export interface HogqlResponse {
  columns?: unknown;
  results?: unknown;
}

/** One day as the export posts it. */
export interface DayTotals {
  day: string;
  rows: OutboundClickRow[];
  unattributed: number;
}

export interface ParsedClickTotals {
  /** Every day of `[from, to]`, in order, empty days included. */
  days: DayTotals[];
  /** Result rows the query returned. Equal to `HOGQL_ROW_LIMIT` means it was cut. */
  resultRows: number;
  /** Rows whose day fell outside the range. Never expected; reported. */
  outOfRange: number;
}

/** A HogQL scalar as a string, with PostHog's empty and `null` forms as null. */
function str(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' || s === 'null' ? null : s;
}

/**
 * Turn a {@link clickTotalsQuery} answer into one payload per day. A group with
 * usable ownership properties becomes a row; any other group (an event from before
 * AECI-933, or a malformed one) is counted in `unattributed`, never guessed. Groups
 * that collapse onto one row key (letter case, a reversed pair key) are summed.
 * Throws when the answer has no `results` array or lacks a column.
 */
export function parseClickTotals(body: HogqlResponse, from: string, to: string): ParsedClickTotals {
  if (!Array.isArray(body.results) || !Array.isArray(body.columns)) {
    throw new Error('PostHog answered without a results and columns array');
  }
  const columns = body.columns.map(String);
  const at = (name: string): number => {
    const i = columns.indexOf(name);
    if (i === -1) throw new Error(`PostHog answer has no "${name}" column`);
    return i;
  };
  const idx = {
    day: at('day'),
    type: at('source_entity_type'),
    id: at('source_entity_id'),
    owner: at('owner_vendor_id'),
    origin: at('link_origin'),
    purpose: at('link_purpose'),
    clicks: at('clicks'),
  };
  const byDay = new Map<string, { rows: Map<string, OutboundClickRow>; unattributed: number }>();
  for (const d of utcDaysBetween(from, to)) byDay.set(d, { rows: new Map(), unattributed: 0 });
  let outOfRange = 0;
  for (const raw of body.results as unknown[]) {
    if (!Array.isArray(raw)) throw new Error('PostHog answered with a result that is not a row');
    const day = str(raw[idx.day]);
    const clicks = Number(raw[idx.clicks]);
    if (!Number.isInteger(clicks) || clicks < 0)
      throw new Error(`Not a count: ${String(raw[idx.clicks])}`);
    const bucket = day === null ? undefined : byDay.get(day);
    if (!bucket) {
      outOfRange += 1;
      continue;
    }
    if (clicks === 0) continue;
    const parsed = OutboundClickRowSchema.safeParse({
      source_entity_type: str(raw[idx.type]),
      source_entity_id: str(raw[idx.id]),
      owner_vendor_id: str(raw[idx.owner])?.toLowerCase() ?? null,
      link_origin: str(raw[idx.origin]),
      link_purpose: str(raw[idx.purpose]),
      clicks,
    });
    if (!parsed.success) {
      bucket.unattributed += clicks;
      continue;
    }
    const key = outboundClickRowKey(parsed.data);
    const seen = bucket.rows.get(key);
    if (seen) seen.clicks += parsed.data.clicks;
    else bucket.rows.set(key, { ...parsed.data });
  }
  return {
    days: [...byDay].map(([day, b]) => ({
      day,
      rows: [...b.rows.values()],
      unattributed: b.unattributed,
    })),
    resultRows: (body.results as unknown[]).length,
    outOfRange,
  };
}

/** The single count of a {@link rawClickCountQuery} answer. */
export function parseRawCount(body: HogqlResponse): number {
  const row = Array.isArray(body.results) ? (body.results[0] as unknown) : undefined;
  const n = Array.isArray(row) ? Number(row[0]) : Number.NaN;
  if (!Number.isInteger(n) || n < 0)
    throw new Error('PostHog answered the raw count without a count');
  return n;
}

/** Total clicks a parse covers, attributed and not. */
export function totalOf(parsed: ParsedClickTotals): number {
  return parsed.days.reduce(
    (a, d) => a + d.unattributed + d.rows.reduce((s, r) => s + r.clicks, 0),
    0,
  );
}
