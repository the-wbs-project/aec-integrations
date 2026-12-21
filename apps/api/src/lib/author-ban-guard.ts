/**
 * AECI-2232: an approve never publishes a banned person's words.
 *
 * Chris ruled "Refuse" on 2026-12-02. Approving a pending review, review update or vendor
 * reply answers `409 AUTHOR_BANNED` while its author is banned. Reject and remove still
 * work. The approve handlers read the author's `profiles.banned_at` before the batch, and
 * add {@link authorNotBannedSentinel} to it, so a ban that commits between the read and
 * the batch still stops the approve. The sentinel fails as "malformed JSON", like the
 * state sentinels beside it, so each handler re-reads the author on a race to say which.
 */

import { ApiErrorCode } from '@aeci/shared';
import { and, eq, isNotNull, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { profiles } from '../db/schema';
import { ApiError } from '../errors';
import { ONE_ROW, abortExpr } from '../db/batch';

/** What the approve was for, as the operator's message names it. */
export type BannedAuthorItem = 'review' | 'review update' | 'reply';

/** True when `profileId` names a banned profile. An anonymized item has no author. */
export async function isAuthorBanned(db: Db, profileId: string | null): Promise<boolean> {
  if (!profileId) return false;
  const [row] = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(eq(profiles.id, profileId), isNotNull(profiles.bannedAt)))
    .limit(1);
  return row !== undefined;
}

/** Fails the approve batch when the author is banned by the time it runs. */
export function authorNotBannedSentinel(db: Db, profileId: string) {
  return db
    .select({
      guard: sql`CASE WHEN EXISTS (SELECT 1 FROM profiles AS p WHERE p.id = ${profileId} AND p.banned_at IS NOT NULL)
        THEN ${abortExpr('author-banned', { inline: true })} END`,
    })
    .from(ONE_ROW);
}

export function authorBannedError(item: BannedAuthorItem): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.AUTHOR_BANNED,
    `The author of this ${item} is banned, so it cannot be approved. Reject it, or unban the author first.`,
  );
}
