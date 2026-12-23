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

import {
  OUTBOUND_CLICKS_MAX_ROWS_PER_DAY,
  OUTBOUND_CLICKS_MAX_ROW_CLICKS,
  OutboundClickRowSchema,
  isUtcDay,
  outboundClickRowKey,
  type OutboundClickRow,
} from '@aeci/shared';

export { isUtcDay };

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

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * The event's properties are set by the browser, and the PostHog project key is public,
 * so anyone can send `external_link_clicked` with any values. The query normalises
 * inside PostHog: a group whose type, id, owner, origin or purpose is not one of the
 * known shapes collapses into ONE null bucket per day, which the parse counts as
 * unattributed. Only well-formed groups stay distinct. A flood of well-formed made-up
 * ids can still make many groups: the parse cuts each day at the row cap
 * ({@link capDay}) and the Worker drops ids the catalog does not hold.
 */
const SRC_TYPE = 'toString(properties.source_entity_type)';
const SRC_ID = 'lower(toString(properties.source_entity_id))';
const OWNER = "lower(coalesce(toString(properties.owner_vendor_id), ''))";
const ORIGIN = 'toString(properties.link_origin)';
const PURPOSE = 'toString(properties.link_purpose)';
const WELL_FORMED = [
  `${SRC_TYPE} IN ('product', 'vendor', 'pair')`,
  `match(${SRC_ID}, '^${UUID_RE}(:${UUID_RE})?$')`,
  `(${OWNER} IN ('', 'null') OR match(${OWNER}, '^${UUID_RE}$'))`,
  `${ORIGIN} IN ('vendor', 'aeci')`,
  `${PURPOSE} IN ('website', 'docs', 'listing', 'social', 'pricing', 'connector', 'source')`,
].join(' AND ');
const ok = (expr: string) => `if(${WELL_FORMED}, ${expr}, NULL)`;

/** The WHERE terms both the grouped and the per-day query use. */
function whereTerms(from: string, to: string): string[] {
  const start = `${from}T00:00:00.000Z`;
  const end = `${shiftUtcDay(to, 1)}T00:00:00.000Z`;
  return [
    "WHERE event = 'external_link_clicked'",
    `    AND timestamp >= toDateTime('${start}')`,
    `    AND timestamp < toDateTime('${end}')`,
    `    AND properties.$host = '${OUTBOUND_CLICKS_HOST}'`,
    "    AND properties.$virt_traffic_type = 'Regular'",
    '    AND {filters}',
  ];
}

/** The HogQL request body for `[from, to]`, both inclusive UTC days. */
export function clickTotalsQuery(from: string, to: string): object {
  return {
    name: 'aeci-outbound-clicks-export',
    query: {
      kind: 'HogQLQuery',
      query: [
        'SELECT',
        "    toString(toDate(toTimeZone(timestamp, 'UTC'))) AS day,",
        `    ${ok(SRC_TYPE)} AS source_entity_type,`,
        `    ${ok(SRC_ID)} AS source_entity_id,`,
        `    if((${WELL_FORMED}) AND ${OWNER} NOT IN ('', 'null'), ${OWNER}, NULL) AS owner_vendor_id,`,
        `    ${ok(ORIGIN)} AS link_origin,`,
        `    ${ok(PURPOSE)} AS link_purpose,`,
        '    count() AS clicks',
        'FROM events',
        ...whereTerms(from, to),
        'GROUP BY day, source_entity_type, source_entity_id, owner_vendor_id, link_origin, link_purpose',
        'ORDER BY day ASC, clicks DESC',
        `LIMIT ${HOGQL_ROW_LIMIT}`,
      ].join('\n'),
      filters: { filterTestAccounts: true },
    },
  };
}

/**
 * Every kept click per day, ungrouped by properties: at most one row per day, so it
 * never meets the row limit. A day cut at the row limit takes its unattributed count
 * from here ({@link cutAtLimit}).
 */
export function dayTotalsQuery(from: string, to: string): object {
  return {
    name: 'aeci-outbound-clicks-export-days',
    query: {
      kind: 'HogQLQuery',
      query: [
        'SELECT',
        "    toString(toDate(toTimeZone(timestamp, 'UTC'))) AS day,",
        '    count() AS clicks',
        'FROM events',
        ...whereTerms(from, to),
        'GROUP BY day',
        'ORDER BY day ASC',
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
  /** True when the day was cut at the row cap or PostHog's row limit. */
  truncated: boolean;
}

/**
 * Cut a day at {@link OUTBOUND_CLICKS_MAX_ROWS_PER_DAY} rows: keep the largest, fold the
 * rest into `unattributed`, and mark it truncated. A day under the cap is unchanged.
 */
export function capDay(d: DayTotals, cap = OUTBOUND_CLICKS_MAX_ROWS_PER_DAY): DayTotals {
  if (d.rows.length <= cap) return d;
  const sorted = [...d.rows].sort((a, b) => b.clicks - a.clicks);
  const kept = sorted.slice(0, cap);
  const folded = sorted.slice(cap).reduce((a, r) => a + r.clicks, 0);
  return { day: d.day, rows: kept, unattributed: d.unattributed + folded, truncated: true };
}

/**
 * A day whose grouped answer hit PostHog's row limit: its rows are the largest groups
 * only. Mark it truncated and take the clicks no kept row holds from the per-day total
 * ({@link dayTotalsQuery}), so no click is lost from the day's count.
 */
export function cutAtLimit(d: DayTotals, dayTotal: number): DayTotals {
  const kept = d.rows.reduce((a, r) => a + r.clicks, 0);
  return { ...d, unattributed: Math.max(d.unattributed, dayTotal - kept), truncated: true };
}

/** A {@link dayTotalsQuery} answer as day → clicks. */
export function parseDayTotals(body: HogqlResponse): Map<string, number> {
  if (!Array.isArray(body.results) || !Array.isArray(body.columns)) {
    throw new Error('PostHog answered without a results and columns array');
  }
  const columns = body.columns.map(String);
  const di = columns.indexOf('day');
  const ci = columns.indexOf('clicks');
  if (di === -1 || ci === -1) throw new Error('PostHog day totals lack a day or clicks column');
  const out = new Map<string, number>();
  for (const raw of body.results as unknown[]) {
    if (!Array.isArray(raw)) throw new Error('PostHog answered with a result that is not a row');
    const n = Number(raw[ci]);
    if (!Number.isInteger(n) || n < 0) throw new Error(`Not a count: ${String(raw[ci])}`);
    out.set(String(raw[di]), n);
  }
  return out;
}

export interface ParsedClickTotals {
  /** Every day of `[from, to]`, in order, empty days included. */
  days: DayTotals[];
  /** Result rows the query returned. Equal to `HOGQL_ROW_LIMIT` means it was cut. */
  resultRows: number;
  /** True when the answer hit {@link HOGQL_ROW_LIMIT}: its last day may be cut. */
  limitHit: boolean;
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
 * Turn a {@link clickTotalsQuery} answer into one payload per day, each cut at the row
 * cap ({@link capDay}). A group with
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
    // Two groups summed past the per-row bound (both orientations of a forged pair key)
    // would make the route refuse the day: the excess goes to unattributed instead.
    if (seen) {
      const sum = seen.clicks + parsed.data.clicks;
      seen.clicks = Math.min(sum, OUTBOUND_CLICKS_MAX_ROW_CLICKS);
      bucket.unattributed += sum - seen.clicks;
    } else bucket.rows.set(key, { ...parsed.data });
  }
  return {
    days: [...byDay].map(([day, b]) =>
      capDay({ day, rows: [...b.rows.values()], unattributed: b.unattributed, truncated: false }),
    ),
    resultRows: (body.results as unknown[]).length,
    limitHit: (body.results as unknown[]).length >= HOGQL_ROW_LIMIT,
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

/**
 * Query `[from, to]`, splitting the range while an answer hits PostHog's row limit. A
 * single day that still hits it (most likely a flood of forged events with made-up
 * ids) is not an error: its largest groups are kept, the rest of its clicks come from
 * the per-day total as unattributed, and it is returned marked truncated, with a
 * warning through `log`. Every other day of the range comes back as normal, so one
 * flooded day never stops the others from posting.
 */
export async function queryClickRange(
  ask: (body: object) => Promise<HogqlResponse>,
  from: string,
  to: string,
  log: (line: string) => void = () => undefined,
): Promise<ParsedClickTotals[]> {
  const parsed = parseClickTotals(await ask(clickTotalsQuery(from, to)), from, to);
  if (!parsed.limitHit) return [parsed];
  if (from === to) {
    const total = parseDayTotals(await ask(dayTotalsQuery(from, to))).get(from) ?? 0;
    log(
      `::warning::${from} returned ${HOGQL_ROW_LIMIT} groups, PostHog's row limit. Keeping the ` +
        'largest groups and counting the rest as unattributed. Check PostHog for forged events.',
    );
    return [{ ...parsed, days: parsed.days.map((d) => cutAtLimit(d, total)) }];
  }
  const days = utcDaysBetween(from, to).length;
  const mid = shiftUtcDay(from, Math.floor(days / 2) - 1);
  log(`  ${from}..${to} hit the row limit; asking in two halves`);
  return [
    ...(await queryClickRange(ask, from, mid, log)),
    ...(await queryClickRange(ask, shiftUtcDay(mid, 1), to, log)),
  ];
}
