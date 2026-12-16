/**
 * The claim forms' account pre-fill (AECI-2443). A signed-in claimant has often told
 * us their name and LinkedIn already, on `/welcome` or `/account`. Both claim forms
 * (`RequestFormBody` and the claim dialog) read `GET /api/account` once after
 * hydration and fill those two fields while they are empty.
 *
 * - Name takes `display_name`, else the sign-in provider's name.
 * - LinkedIn takes `details.linkedin_url`.
 * - Title is not filled. The account holds a role category, not a job title.
 * - Both stay editable (Stage 1 spec §4.8: pre-fill, never lock).
 * - Browser-only, so cached HTML never carries a person's answers. A failed read
 *   leaves the form as it was (`ACCOUNT_ONBOARDING_SPEC.md` §8, the review-form rule).
 */
import type { AccountApi } from '../account/account-api';

export interface ClaimantPrefill {
  name: string | null;
  linkedin: string | null;
}

export async function readClaimantPrefill(account: AccountApi): Promise<ClaimantPrefill | null> {
  const profile = await account.getProfile().then(
    (p) => p,
    () => null,
  );
  if (!profile) return null;
  const name = profile.display_name?.trim() || profile.suggested_display_name?.trim() || null;
  const linkedin = profile.details?.linkedin_url?.trim() || null;
  return { name, linkedin };
}
