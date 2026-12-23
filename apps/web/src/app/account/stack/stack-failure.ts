import { HttpErrorResponse } from '@angular/common/http';

import { ApiErrorCode, STACK_MAX_GROUPS } from '@aeci/shared';

/**
 * Why a My stack write failed, in the terms every surface words alike (AECI-2551,
 * `docs/MY_STACK_SPEC.md` §6 "When a save fails"):
 *
 *  - `session`: `401`, and the browser holds no session that a refresh could repair.
 *    The reader is told the session ended and offered sign-in (`aec-stack-session-ended`).
 *  - `rate`: `429 RATE_LIMITED`, the `write` bucket of 30 a minute. No `Retry-After` is
 *    sent (`docs/waf-rate-limits.md` §6.1), so the text says to wait a minute.
 *  - `limit`: `422 STACK_LIMIT`. `details.limit` says which cap.
 *  - `duplicate`: `409 STACK_GROUP_DUPLICATE`.
 *  - `stale`: `404 NOT_FOUND` while the feature is on: the item or group went away in
 *    another tab. The store has already re-read the list.
 *  - `error`: anything else: the network, a 5xx, a 400.
 *
 * `off` (the switch went off, `404` on the re-read) is the store's own `availability`,
 * and every surface hides then, so it has no text here.
 */
export type StackFailure = 'session' | 'rate' | 'limit' | 'duplicate' | 'stale' | 'error';

/** The API's error envelope code, or `null`. */
function codeOf(err: HttpErrorResponse): unknown {
  const body = err.error as { error?: { code?: unknown } } | null;
  return body?.error?.code ?? null;
}

/** The kind of a write's failure. A `401` is `session` only once the store says so. */
export function stackFailureOf(err: unknown, sessionEnded: boolean): StackFailure {
  if (!(err instanceof HttpErrorResponse)) return 'error';
  if (err.status === 401) return sessionEnded ? 'session' : 'error';
  if (err.status === 429) return 'rate';
  if (err.status === 422 && codeOf(err) === ApiErrorCode.STACK_LIMIT) return 'limit';
  if (err.status === 409 && codeOf(err) === ApiErrorCode.STACK_GROUP_DUPLICATE) {
    return 'duplicate';
  }
  if (err.status === 404) return 'stale';
  return 'error';
}

/** Which cap a `422 STACK_LIMIT` hit: `items` unless the API says `groups`. */
export function stackLimitKind(err: unknown): 'items' | 'groups' {
  if (!(err instanceof HttpErrorResponse)) return 'items';
  const body = err.error as { error?: { details?: { limit?: unknown } } } | null;
  return body?.error?.details?.limit === 'groups' ? 'groups' : 'items';
}

/** "Your stack is full." The add box's own sentence at 200 products too. */
export function stackFullText(): string {
  return $localize`:@@myStack.fail.full:Your stack is full. Remove a product to add another.`;
}

/** The 20-group cap. "New group" says it too, once the cap is reached. */
export function stackGroupsFullText(): string {
  return $localize`:@@myStack.fail.groupsFull:You can have up to ${STACK_MAX_GROUPS}:MAX: groups.`;
}

/**
 * The one sentence for a failure, the same on the stack page, its two dialogs, the
 * product page and the totals control. `null` for `session`, which renders
 * `aec-stack-session-ended` in its place, and for `duplicate`, whose text names the
 * stored group and belongs to the group form.
 */
export function stackFailureText(
  kind: StackFailure,
  limit: 'items' | 'groups' = 'items',
): string | null {
  switch (kind) {
    case 'session':
    case 'duplicate':
      return null;
    case 'rate':
      return $localize`:@@myStack.fail.rate:Too many changes in a short time. Wait a minute, then try again.`;
    case 'limit':
      return limit === 'groups' ? stackGroupsFullText() : stackFullText();
    case 'stale':
      return $localize`:@@myStack.fail.stale:Your stack changed in another tab. This page now shows the latest version.`;
    default:
      return $localize`:@@myStack.fail.error:Could not save that change. Try again.`;
  }
}
