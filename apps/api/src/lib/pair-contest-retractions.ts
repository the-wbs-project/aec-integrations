/**
 * The "To retract in the review app" read (AECI-2170, AECI-2270, `ADMIN_PANEL_SPEC.md`
 * §5.12). An accepted "not offered" report never writes a live row AECi holds: promote
 * owns it (§4.6.4), so the operator retracts it upstream within five business days of
 * the accept, as the Listing Accuracy Policy promises.
 *
 * One module computes the retract-by instant and the list, so `/admin/contests`
 * (`GET /api/admin/pair-contests?retractions=true`) and the daily
 * `pair_contest_retraction_overdue` check (`data-quality.ts`) never disagree.
 */

import type { AdminPairContest, PairKeyRowWire } from '@aeci/shared';
import { and, desc, eq, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { syncServicePairContests, vendors } from '../db/schema';
import { businessWindowEnd } from './business-days';
import { descNullsLast } from './collation';
import { isVendorHeld } from './integration-claims';
import { pairContestWireRows, type PairContestRow } from './sync-service-pair-contests';
import {
  pairKeyString,
  rowsOnPairKeys,
  type PairKey,
  type PairKeyRow,
} from './sync-service-pair-rights';
import { jsonEach } from '../db/dialect';

/** The business days AECi has to retract an AECi-held row after an accept. The Listing
 *  Accuracy Policy's "within five business days". */
export const RETRACT_WITHIN_BUSINESS_DAYS = 5;

/** How many accepted existence reports the retraction list scans. */
export const RETRACTION_SCAN_LIMIT = 200;

/** A row AECi holds and the site still shows: what the review app must retract. */
export function isUpstreamLive(row: PairKeyRow): boolean {
  return row.retiredAt === null && !isVendorHeld(row);
}

/**
 * The retract-by instant of a report: five business days after the accept, while any
 * row AECi holds on its pair key is still live. `null` when the report is not accepted,
 * has no decision time, is not an existence report (no key rows), or nothing AECi holds
 * is live on its key.
 */
export function retractByOf(
  row: Pick<PairContestRow, 'status' | 'decidedAt'>,
  keyRows: readonly PairKeyRow[] | null,
): string | null {
  return keyRows && row.status === 'accepted' && row.decidedAt && keyRows.some(isUpstreamLive)
    ? businessWindowEnd(row.decidedAt, RETRACT_WITHIN_BUSINESS_DAYS)
    : null;
}

/**
 * Admin wire rows (AECI-2170): the vendor shape plus every row on each existence
 * report's pair key and, on an accepted one with an AECi-held row still live, the
 * retract-by instant. Reads: the vendor shape's, then two for every key's rows and one
 * for their owners' names, never one per report.
 */
export async function adminPairContestWireRows(
  db: Db,
  rows: readonly PairContestRow[],
): Promise<AdminPairContest[]> {
  const wire = await pairContestWireRows(db, rows);
  const keyOf = (w: (typeof wire)[number]): PairKey | null => {
    const { connector, product_a, product_b } = w.pair;
    return w.kind === 'existence' && connector && product_a && product_b
      ? { connectorProductId: connector.id, productAId: product_a.id, productBId: product_b.id }
      : null;
  };
  const keys = wire.map(keyOf);
  const byKey = await rowsOnPairKeys(
    db,
    keys.filter((k): k is PairKey => k !== null),
  );
  const ownerIds = [
    ...new Set(
      [...byKey.values()].flat().flatMap((r) => (r.builtByVendorId ? [r.builtByVendorId] : [])),
    ),
  ];
  const owners = ownerIds.length
    ? await db
        .select({ id: vendors.id, name: vendors.companyName })
        .from(vendors)
        .where(sql`${vendors.id} IN (SELECT value FROM ${jsonEach(JSON.stringify(ownerIds))})`)
    : [];
  const ownerName = new Map(owners.map((o) => [o.id, o.name]));
  return wire.map((w, n) => {
    const key = keys[n];
    const keyRows = key ? (byKey.get(pairKeyString(key)) ?? []) : null;
    return {
      ...w,
      key_rows: keyRows
        ? keyRows.map(
            (r): PairKeyRowWire => ({
              id: r.id,
              anchor: r.anchor,
              name: r.name,
              owner_vendor_id: r.builtByVendorId,
              owner_name: r.builtByVendorId ? (ownerName.get(r.builtByVendorId) ?? null) : null,
              held: isVendorHeld(r) ? 'vendor' : 'aeci',
              retired: r.retiredAt !== null,
            }),
          )
        : null,
      retract_by: retractByOf(rows[n]!, keyRows),
    };
  });
}

/**
 * The accepted existence reports whose pair key still has a live AECi-held row, one per
 * key, earliest retract-by first. Computed in memory over the newest
 * {@link RETRACTION_SCAN_LIMIT} accepted existence reports. A key drops off once promote
 * retracts its AECi-held rows.
 */
export async function listPendingRetractions(db: Db): Promise<AdminPairContest[]> {
  const t = syncServicePairContests;
  // Timestamp then id: both BINARY orderings.
  const rows = await db
    .select()
    .from(t)
    .where(and(eq(t.status, 'accepted'), eq(t.kind, 'existence')))
    .orderBy(descNullsLast(t.decidedAt), desc(t.id))
    .limit(RETRACTION_SCAN_LIMIT);
  const seen = new Set<string>();
  return (
    (await adminPairContestWireRows(db, rows))
      .filter((r) => r.retract_by !== null)
      // ISO instants, then id: BINARY.
      .sort((a, b) =>
        a.retract_by! < b.retract_by!
          ? -1
          : a.retract_by! > b.retract_by!
            ? 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
      )
      .filter((r) => {
        const key = `${r.pair.connector?.id}|${r.pair.product_a?.id}|${r.pair.product_b?.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
  );
}
