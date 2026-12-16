import { z } from 'zod';

import { canonicalPairIds } from '../pair-page-path';

/**
 * The daily outbound-click export (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §3.8,
 * `API_CONTRACTS.md` §6.12b). Machine to machine, behind
 * `Authorization: Bearer <OUTBOUND_CLICKS_INGEST_TOKEN>`:
 *
 *   POST /api/internal/outbound-clicks/day   — replace one UTC day's totals.
 *
 * The caller is `apps/api/scripts/outbound-clicks-export.ts` on a GitHub-hosted runner
 * (`.github/workflows/outbound-clicks-export.yml`). Outbound clicks exist only as the
 * consented PostHog event `external_link_clicked` (`ANALYTICS.md` §4), and ADR 0024
 * keeps every PostHog key out of the Workers. So the runner asks PostHog for daily
 * totals, grouped inside PostHog, and posts them here one day at a time.
 *
 * **Only totals cross.** A row is a count of clicks for one day, source page, link
 * owner, link origin and link purpose. No person, session, IP address or event row
 * leaves PostHog. Every id on a row is a catalog id (a product, a vendor, a pair key).
 *
 * Framework-agnostic package (no `$localize`).
 */

/**
 * The first day the Worker accepts. `external_link_clicked` gained the five ownership
 * properties with AECI-933, merged 2026-10-10 (`VENDOR_PERFORMANCE_SPEC.md` §3.2).
 * Older events carry none of them and are never backfilled from URLs, so a day before
 * it would record zero delivered clicks that were never measured. A day of the
 * production deploy itself may mix both shapes: its `unattributed` count says so.
 */
export const OUTBOUND_CLICKS_FIRST_DAY = '2026-10-10';

/**
 * How long `outbound_click_daily` and its ledger keep a day: 730 days, PostHog's
 * product-event retention on our plan ("up to 2 years", Privacy Policy "Retention",
 * `ANALYTICS.md` §8). The totals are derived from those events, so they are never
 * kept longer than the events they count.
 */
export const OUTBOUND_CLICKS_RETENTION_DAYS = 730;

/**
 * Rows one day may carry. A day holds one row per clicked source page, owner, origin
 * and purpose, so a few hundred is a busy day. The PostHog project key is public, so a
 * third party can send `external_link_clicked` with made-up ids and push a day past
 * this. The runner keeps the day's largest rows up to the cap, folds the rest into
 * `unattributed` and sends `truncated: true`, which the ledger records. A post over the
 * cap is refused with 400 (zod), so a runner bug is loud.
 */
export const OUTBOUND_CLICKS_MAX_ROWS_PER_DAY = 5_000;

/** The largest unattributed count one day may carry: a bound well above any real day,
 *  so a flood of forged events folds in rather than failing the post. */
export const OUTBOUND_CLICKS_MAX_DAY_CLICKS = 1_000_000_000;

/** The largest count one row may carry. A bound, not a forecast. */
export const OUTBOUND_CLICKS_MAX_ROW_CLICKS = 1_000_000;

/** `source_entity_type` on `external_link_clicked`: the kind of page the click came from. */
export const OutboundClickSourceTypeSchema = z.enum(['product', 'vendor', 'pair']);
export type OutboundClickSourceType = z.infer<typeof OutboundClickSourceTypeSchema>;

/** `link_origin`: the owner's own link, or AECi's curated fallback (§3.2). */
export const OutboundClickOriginSchema = z.enum(['vendor', 'aeci']);
export type OutboundClickOrigin = z.infer<typeof OutboundClickOriginSchema>;

/** `link_purpose` (§3.2). `connector` is reserved; `source` is AECI-1614's link. */
export const OutboundClickPurposeSchema = z.enum([
  'website',
  'docs',
  'listing',
  'social',
  'pricing',
  'connector',
  'source',
]);
export type OutboundClickPurpose = z.infer<typeof OutboundClickPurposeSchema>;

/** Who posted a day: the daily schedule, or a manual dispatch (a re-run or the backfill). */
export const OutboundClickPullSourceSchema = z.enum(['daily', 'manual']);
export type OutboundClickPullSource = z.infer<typeof OutboundClickPullSourceSchema>;

/** A `YYYY-MM-DD` that is a real calendar day: `2026-11-31` and `2026-02-30` are not. */
export function isUtcDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

const UtcDaySchema = z.string().refine(isUtcDay, 'Expected a real YYYY-MM-DD day');
const UuidSchema = z.string().uuid();
const PairKeySchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    'Expected a pair key, uuid:uuid',
  );

/**
 * One total. `source_entity_id` is a product or vendor uuid, or a pair key `a:b`
 * (`canonicalPairIds`), matching `source_entity_type`. `owner_vendor_id` is null when
 * the event said the owner is unknown.
 */
export const OutboundClickRowSchema = z
  .object({
    source_entity_type: OutboundClickSourceTypeSchema,
    source_entity_id: z.string().min(1).max(80),
    owner_vendor_id: UuidSchema.nullable(),
    link_origin: OutboundClickOriginSchema,
    link_purpose: OutboundClickPurposeSchema,
    clicks: z.number().int().min(1).max(OUTBOUND_CLICKS_MAX_ROW_CLICKS),
  })
  .superRefine((r, ctx) => {
    const [x, y] = r.source_entity_id.toLowerCase().split(':');
    const ok =
      r.source_entity_type === 'pair'
        ? PairKeySchema.safeParse(r.source_entity_id).success && x !== y
        : UuidSchema.safeParse(r.source_entity_id).success;
    if (!ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['source_entity_id'],
        message: `Not a ${r.source_entity_type === 'pair' ? 'pair key' : 'uuid'}`,
      });
    }
  });
export type OutboundClickRow = z.infer<typeof OutboundClickRowSchema>;

/** The key a row is unique on within a day. A pair key is compared in canonical order. */
export function outboundClickRowKey(r: OutboundClickRow): string {
  return [
    r.source_entity_type,
    outboundClickSourceKey(r.source_entity_type, r.source_entity_id),
    r.owner_vendor_id?.toLowerCase() ?? '',
    r.link_origin,
    r.link_purpose,
  ].join('|');
}

/**
 * The stored form of a `source_entity_id`: lowercased, and a pair key in canonical
 * order (`canonicalPairIds`, lower id first, BINARY), so both URL orientations of a
 * pair are one key.
 */
export function outboundClickSourceKey(type: OutboundClickSourceType, id: string): string {
  const lower = id.toLowerCase();
  if (type !== 'pair') return lower;
  const [x = '', y = ''] = lower.split(':');
  return canonicalPairIds(x, y).join(':');
}

/**
 * `POST /api/internal/outbound-clicks/day`. Replaces the day whole: the rows the day
 * held before are deleted, so a re-pull that lost a row loses it here too.
 *
 * - `rows` may be empty: a day with no attributed click is a real zero once pulled.
 * - `unattributed` counts the day's `external_link_clicked` events that carried no
 *   usable ownership properties (sent before AECI-933, or malformed). They are counted,
 *   never guessed into a row.
 * - Rows are unique on {@link outboundClickRowKey}. The runner sums duplicates first.
 * - `truncated` is true when the runner cut the day at
 *   {@link OUTBOUND_CLICKS_MAX_ROWS_PER_DAY} rows or PostHog's row limit, folding the
 *   rest into `unattributed`. The ledger records it and the report notes it.
 */
export const OutboundClickDayRequestSchema = z
  .object({
    day: UtcDaySchema,
    rows: z.array(OutboundClickRowSchema).max(OUTBOUND_CLICKS_MAX_ROWS_PER_DAY),
    unattributed: z.number().int().min(0).max(OUTBOUND_CLICKS_MAX_DAY_CLICKS),
    truncated: z.boolean().default(false),
    source: OutboundClickPullSourceSchema,
  })
  .superRefine((r, ctx) => {
    const seen = new Set<string>();
    r.rows.forEach((row, i) => {
      const key = outboundClickRowKey(row);
      if (seen.has(key)) {
        ctx.addIssue({ code: 'custom', path: ['rows', i], message: 'Duplicate row key' });
      }
      seen.add(key);
    });
  });
export type OutboundClickDayRequest = z.infer<typeof OutboundClickDayRequestSchema>;

/**
 * `200`: the day is stored and ledgered. `rows` and `clicks` are what was stored.
 * `unresolved` counts the clicks of rows dropped at write time because a source page
 * id or a link owner id does not exist in the catalog: a forged or stale id is never
 * stored as a real click. The ledger keeps the count. A row that resolved when written
 * and loses its entity later keeps its row, with that column NULLed by the FK.
 */
export const OutboundClickDayResponseSchema = z.object({
  day: UtcDaySchema,
  rows: z.number().int().nonnegative(),
  clicks: z.number().int().nonnegative(),
  unattributed: z.number().int().nonnegative(),
  unresolved: z.number().int().nonnegative(),
  truncated: z.boolean(),
  /** True when the day had a ledger row before this post. */
  replaced: z.boolean(),
});
export type OutboundClickDayResponse = z.infer<typeof OutboundClickDayResponseSchema>;
