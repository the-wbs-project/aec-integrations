import { isStatus } from '../http-status';

/**
 * What a failed `PATCH /api/admin/claims/:id` means to the operator (AECI-1947).
 * `/admin/claims` and `/admin/claims/:id` both decide claims through
 * `<aec-claim-decision>`, so they read a refusal the same way from this one place.
 *
 * - `alreadyDecided`: a 422 (terminal, or another admin got there first), or a 409
 *   `CLAIM_ALREADY_DECIDED` (AECI-1368: a company owner, another admin or the
 *   fallback cron decided it between load and commit). The queue drops the row; the
 *   detail page reloads the claim to show the decision that won.
 * - `failed`: the form stays open with this message. A plain 409 is an identity
 *   conflict (a site admin, or a seat on another vendor). A 403
 *   `ACCOUNT_LOGIN_UNVERIFIED` is the AECI-2405 sign-in check. A 503 is the AECI-530
 *   state: identity resolution is not configured, and reject still works. Anything
 *   else is a retryable failure.
 *
 * Structural, not `instanceof HttpErrorResponse`: the admin area is lazily chunked
 * (`http-status.ts`).
 */
export type ClaimModerationFailure =
  | { readonly kind: 'alreadyDecided' }
  | { readonly kind: 'failed'; readonly message: string };

export function claimModerationFailure(err: unknown): ClaimModerationFailure {
  if (isStatus(err, 422) || errorCode(err) === 'CLAIM_ALREADY_DECIDED') {
    return { kind: 'alreadyDecided' };
  }
  // AECI-2405: the claimant's account has a sign-in we could not confirm. Nothing was
  // granted, and the fix is the runbook, not a retry.
  if (isStatus(err, 403) && errorCode(err) === 'ACCOUNT_LOGIN_UNVERIFIED') {
    return {
      kind: 'failed',
      message: $localize`:@@admin.claims.action.loginUnverified:This account has a sign-in we could not confirm. The seat was not granted. See the runbook.`,
    };
  }
  if (isStatus(err, 409)) {
    return {
      kind: 'failed',
      message: $localize`:@@admin.claims.action.conflict:Grant blocked: the claimant's account is a site admin or already claims a different vendor.`,
    };
  }
  if (isStatus(err, 503)) {
    return {
      kind: 'failed',
      message: $localize`:@@admin.claims.action.unavailable:Grant unavailable: the claimant identity service isn't configured. Reject still works.`,
    };
  }
  return {
    kind: 'failed',
    message: $localize`:@@admin.claims.action.failed:Something went wrong. Please try again.`,
  };
}

/** The API error envelope's `error.code`, or null. */
function errorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const body = (err as { error?: unknown }).error as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return typeof code === 'string' ? code : null;
}
