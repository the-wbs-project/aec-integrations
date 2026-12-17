/**
 * Whether a private row thread is unread for one seat (AECI-1952,
 * `STAGE_2_ATTESTATIONS_SPEC.md` §15.8, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.26).
 *
 * The digest's rule (`loadUnreadThreadCounts` in `lib/attestation-notify.ts`), for one
 * seat instead of every seat at once. A thread is unread when it is open, still on a
 * row (`claim_id` set), and holds a non-deleted message from the OTHER company that is
 * newer than the seat's `claim_thread_reads.read_at`, or the seat has no marker.
 *
 * Used as a column by the Discussions list (`GET /api/vendor/threads`), as its
 * `unread` filter, and as the count in `GET /api/vendor/needs`, so the row mark, the
 * filter, the tab count and the digest cannot disagree. Opening a thread upserts the
 * marker, which clears it.
 *
 * The compare is on text: `read_at` is written with `toISOString()`, the format of
 * `created_at`. The marker lookup is the `(thread_id, profile_id)` primary key, and the
 * message scan is `claim_thread_messages_thread_created_idx`.
 */
import { and, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';

import { claimThreadMessages, claimThreadReads, claimThreads } from '../db/schema';

export function threadUnreadWhere(vendorId: string, profileId: string): SQL {
  const readAt = sql`(SELECT ${claimThreadReads.readAt} FROM ${claimThreadReads} WHERE ${claimThreadReads.threadId} = ${claimThreads.id} AND ${claimThreadReads.profileId} = ${profileId})`;
  return and(
    isNull(claimThreads.closedAt),
    isNotNull(claimThreads.claimId),
    sql`EXISTS (SELECT 1 FROM ${claimThreadMessages} WHERE ${claimThreadMessages.threadId} = ${claimThreads.id} AND ${claimThreadMessages.deletedAt} IS NULL AND ${claimThreadMessages.authorVendorId} <> ${vendorId} AND ${claimThreadMessages.createdAt} > coalesce(${readAt}, ''))`,
  )!;
}
