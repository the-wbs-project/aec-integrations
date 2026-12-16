/**
 * Claimant identity resolution (AECI-527 / `docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §2).
 *
 * A `vendor_requests` claim row carries `submitter_email` ONLY — the claim form is
 * anonymous, so there is no auth-user id to link. Before AECI-519 can grant a
 * verified vendor account it needs that email resolved to a Supabase
 * `auth.users` identity, because the D1 `profiles` row is keyed (by convention,
 * with no cross-system FK — AECI-254) to `auth.users.id` = the JWT `sub`.
 *
 * This module composes the GoTrue identity seams (#4a/#4b, `lib/supabase-admin.ts`)
 * with one D1 `profiles` read into the contract the grant consumes. It is the
 * ONLY place that knows both systems: `supabase-admin.ts` stays a pure HTTP
 * client with no DB dependency, and the grant handler stays a batch builder.
 *
 * SIDE-EFFECT PROFILE: reads only, EXCEPT the account create on the `invited`
 * path — so this must not be called from a read-only surface (the admin claim
 * queue uses `fetchAuthAccountsByEmail` for its signal instead). The resolution
 * order — lookup → create-if-absent → profile read → classify — guarantees a
 * create is never spent on a claim that a conflict then rejects, because a
 * conflict is only possible when an auth user already exists. Pass
 * `provision: false` for a lookup-only resolution (no create) — used when
 * re-approving a terminal `resolved` claim, where provisioning would orphan an
 * `auth.users` row the caller is about to reject as an invalid transition.
 */

import { eq } from 'drizzle-orm';

import type { Db } from '../db/client';
import { profiles, vendors } from '../db/schema';
import type { Env } from '../env';
import type { ClaimRejectionReason } from './email';
import { createAuthUser, findAuthUserByEmail } from './supabase-admin';

/** The `profiles` columns exclusivity needs, plus what AECI-519's audit wants. */
export interface ClaimantProfileSnapshot {
  id: string;
  role: string;
  vendorId: string | null;
  /** Surfaced so AECI-519 can decide about granting a seat to a banned account
   *  (§7 / AECI-524 owns ban policy). NOT treated as a conflict here. */
  bannedAt: string | null;
  /** The name the account holds now. The grant fills it from the claim only when
   *  it is null or blank, and this snapshot is what its audit row reports
   *  (AECI-1280). */
  displayName: string | null;
}

/** Role/vendor exclusivity verdicts (`docs/STAGE_2_SPEC.md` §8.3(3)). */
export type ClaimantConflict = 'already_admin' | 'other_vendor';

export interface ClaimantResolutionInput {
  /** `vendor_requests.submitter_email`, verbatim — normalized inside the seams. */
  email: string;
  /**
   * The VENDOR being claimed. For a `target_type='product'` claim, AECI-519 must
   * resolve the product's vendor BEFORE calling — passing a product id here
   * compares against a value `profiles.vendor_id` can never hold, so exclusivity
   * would silently never conflict.
   */
  vendorId: string;
  /**
   * Whether to PROVISION an account when no auth user owns the email (the §2
   * invite path). Defaults to `true` (a fresh grant). Pass `false` to re-approve a
   * terminal (`resolved`) claim: provisioning is never a valid outcome there, so a
   * lookup-only resolution returns `not_found` instead of orphaning an
   * `auth.users` row the caller immediately 422s.
   */
  provision?: boolean;
}

/**
 * The contract AECI-519's grant switches on. A discriminated union rather than
 * thrown errors: this is a `lib/` seam, so HTTP mapping belongs to the route
 * (§2 pins the intended mapping — `conflict` → 409, `unavailable`/`error` → 503
 * `DEPENDENCY_FAILURE`).
 */
export type ClaimantResolution =
  /** An auth user already owned this email; link its id. `profile` is its current
   *  D1 row, or `null` when the account has never signed in. */
  | {
      outcome: 'linked';
      userId: string;
      email: string;
      profile: ClaimantProfileSnapshot | null;
    }
  /** No auth user existed, so one was provisioned. Onboarding comms are the
   *  `claim-approved` email (AECI-528) — see `createAuthUser` for why no GoTrue
   *  invite email is sent. A re-run for the same email returns `linked`. */
  | { outcome: 'invited'; userId: string; email: string; profile: null }
  /** An explicit exclusivity error, never a silent overwrite (§2). Nothing was
   *  created and nothing was written. */
  | {
      outcome: 'conflict';
      reason: ClaimantConflict;
      userId: string;
      email: string;
      profile: ClaimantProfileSnapshot;
    }
  /** Supabase admin creds are absent (local `wrangler dev`).
   *  Resolution is IMPOSSIBLE here, not negative — the grant must refuse rather
   *  than half-grant. */
  | { outcome: 'unavailable' }
  /** No auth user owns this email AND provisioning was not requested
   *  (`input.provision === false`). Distinct from `unavailable` (creds absent):
   *  here the lookup succeeded, the account simply does not exist and — crucially —
   *  none was created. Only reachable for a terminal-claim re-approve. */
  | { outcome: 'not_found' }
  /** GoTrue was reachable but errored. */
  | { outcome: 'error'; stage: 'lookup' | 'create'; status?: number; message?: string };

/**
 * `role`/`vendor_id` are single-valued (§2 / `docs/STAGE_2_SPEC.md` §8.3(3)):
 *  - `admin` → never granted `vendor_admin`, whatever its `vendor_id`.
 *  - any non-null `vendor_id` pointing elsewhere → one vendor per account at
 *    launch (a `vendors.parent_company` multi-vendor admin uses separate
 *    accounts).
 *  - the SAME vendor → NOT a conflict. A second seat is the expected case;
 *    multi-seat is schema-native (no uniqueness on `profiles.vendor_id`).
 *
 * Pure, so the rule is testable without the D1 harness and reusable by a future
 * revoke path (§7) that already holds the row. It reads only `role` and
 * `vendorId`, so the admin claim queue's `claimant_seat` signal (AECI-1420)
 * passes its narrower page-wide profile read straight in.
 */
export function classifyClaimantConflict(
  profile: Pick<ClaimantProfileSnapshot, 'role' | 'vendorId'> | null,
  vendorId: string,
): ClaimantConflict | null {
  if (!profile) return null;
  if (profile.role === 'admin') return 'already_admin';
  if (profile.vendorId !== null && profile.vendorId !== vendorId) return 'other_vendor';
  return null;
}

async function readProfileSnapshot(
  db: Db,
  userId: string,
): Promise<ClaimantProfileSnapshot | null> {
  const row = await db.query.profiles.findFirst({
    columns: { id: true, role: true, vendorId: true, bannedAt: true, displayName: true },
    where: eq(profiles.id, userId),
  });
  return row ?? null;
}

/**
 * Resolve a claim's `submitter_email` to the auth-user id AECI-519 links, or
 * provision one. Never throws — every failure mode is an `outcome`.
 *
 * The GoTrue seams are injected as trailing optional params (the house DI shape,
 * cf. `routes/account.ts` `deleteAuthUser`) so the contract is unit-testable with
 * no `fetch` and no live Supabase.
 */
export async function resolveClaimantIdentity(
  db: Db,
  env: Env,
  input: ClaimantResolutionInput,
  findUser: typeof findAuthUserByEmail = findAuthUserByEmail,
  createUser: typeof createAuthUser = createAuthUser,
): Promise<ClaimantResolution> {
  const found = await findUser(env, input.email);
  if (found.skipped) return { outcome: 'unavailable' };
  if (!found.ok) {
    return { outcome: 'error', stage: 'lookup', status: found.status, message: found.error };
  }

  let user = found.user;
  let invited = false;

  if (!user) {
    // Lookup-only mode (terminal-claim re-approve): never provision — that would
    // orphan an `auth.users` row the caller is about to 422 as invalid (§3).
    if (input.provision === false) return { outcome: 'not_found' };
    const created = await createUser(env, input.email);
    if (created.skipped) return { outcome: 'unavailable' };

    if (created.alreadyExists) {
      // GoTrue says a user owns this email but the substring `?filter=` lookup
      // missed it — a concurrent create, or a row the case-sensitive LIKE can't
      // reach. Re-resolve ONCE. A second miss is surfaced as an explicit error
      // so a reviewer links by hand: §2 mandates explicit errors, never a silent
      // overwrite of somebody else's account.
      const retry = await findUser(env, input.email);
      if (!retry.ok || !retry.user) {
        return {
          outcome: 'error',
          stage: 'create',
          status: created.status,
          message: 'email_exists but the user could not be resolved by email',
        };
      }
      user = retry.user;
    } else if (!created.ok || !created.user) {
      return { outcome: 'error', stage: 'create', status: created.status, message: created.error };
    } else {
      user = created.user;
      invited = true;
    }
  }

  const profile = await readProfileSnapshot(db, user.id);
  const reason = classifyClaimantConflict(profile, input.vendorId);
  if (reason && profile) {
    // Carry the snapshot so AECI-519 can record the before-state in its audit
    // metadata without a second D1 read.
    return { outcome: 'conflict', reason, userId: user.id, email: user.email, profile };
  }

  return invited
    ? { outcome: 'invited', userId: user.id, email: user.email, profile: null }
    : { outcome: 'linked', userId: user.id, email: user.email, profile };
}

/**
 * The lookup-only account check a claim runs before it is routed or accepted
 * (AECI-1420, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10). It asks one question: does the
 * typed address already hold a seat on another company, or is it a staff account?
 *
 *   - `conflict`: yes. `otherVendorName` is that company's name, read here so the
 *     reasoned `claim-rejected` email can name it (`null` for a staff account with no
 *     vendor, or a vendor row that is gone).
 *   - `clear`: no. The account does not exist, has no seat, or has a seat on THIS
 *     vendor, which is the expected second seat (§2).
 *   - `unavailable`: we could not tell. Supabase admin creds are absent, GoTrue
 *     errored, or the D1 read threw. The caller decides what that means: the submit
 *     proceeds as before, the owner Accept refuses with a 503.
 *
 * Never throws, and never provisions an account (`provision: false`). One GoTrue call
 * with the seam's own timeout, then at most two D1 reads.
 */
export type ClaimAccountCheck =
  /** `userId`: the account's id when one exists (AECI-2428 reads its marketing opt-out). */
  | { outcome: 'clear'; userId?: string }
  | { outcome: 'unavailable' }
  | {
      outcome: 'conflict';
      conflict: ClaimantConflict;
      otherVendorId: string | null;
      otherVendorName: string | null;
    };

export async function checkClaimAccount(
  db: Db,
  env: Env,
  input: { email: string; vendorId: string },
  resolve: typeof resolveClaimantIdentity = resolveClaimantIdentity,
): Promise<ClaimAccountCheck> {
  try {
    const resolution = await resolve(db, env, {
      email: input.email,
      vendorId: input.vendorId,
      provision: false,
    });
    switch (resolution.outcome) {
      case 'conflict': {
        const otherVendorId = resolution.profile.vendorId;
        const other = otherVendorId
          ? await db.query.vendors.findFirst({
              columns: { companyName: true },
              where: eq(vendors.id, otherVendorId),
            })
          : undefined;
        return {
          outcome: 'conflict',
          conflict: resolution.reason,
          otherVendorId,
          otherVendorName: other?.companyName ?? null,
        };
      }
      case 'unavailable':
      case 'error':
        return { outcome: 'unavailable' };
      case 'linked':
      case 'invited':
        return { outcome: 'clear', userId: resolution.userId };
      default:
        return { outcome: 'clear' };
    }
  } catch (error) {
    console.warn(
      'claim account check failed',
      error instanceof Error ? error.message : String(error),
    );
    return { outcome: 'unavailable' };
  }
}

/** The transition and audit `reason` of an account-conflict reject (AECI-1420). */
export const ACCOUNT_CONFLICT_REASON = 'account_conflict';
/** The audit `source` of a reject no person made (AECI-1420). */
export const SYSTEM_CLAIM_SOURCE = 'system';

/**
 * The audit metadata of a claim the system rejected for an account conflict
 * (AECI-1420). The same keys on the submit-time reject and the Accept guard, so the
 * trail reads the same whichever path caught it.
 */
export function accountConflictMetadata(
  check: Extract<ClaimAccountCheck, { outcome: 'conflict' }>,
): Record<string, unknown> {
  return { conflict: check.conflict, other_vendor_id: check.otherVendorId };
}

/** The reason the reasoned `claim-rejected` email and the AECi alert state (AECI-1420). */
export function accountConflictEmailReason(
  check: Extract<ClaimAccountCheck, { outcome: 'conflict' }>,
): ClaimRejectionReason {
  return check.conflict === 'already_admin'
    ? { kind: 'already_admin' }
    : { kind: 'other_vendor', otherVendorName: check.otherVendorName ?? '' };
}
