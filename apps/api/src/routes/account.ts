/**
 * `GET` / `PATCH` / `DELETE /api/account` (AECI-202 / Phase 5.11) — Drizzle/D1
 * (ADR 0016 / AECI-253, AECI-254).
 *
 * Auth-gated by `requireAuth()`; `c.get('auth')` is the verified session. `userId`
 * is the token `sub` — the id of both the `profiles` row (D1) and the `auth.users`
 * row (Supabase).
 *
 * ── The queue counts on the read shapes (AECI-617, AECI-922) ───────────────────
 * `GET`/`PATCH` return the three Operations queue counts for `role === 'admin'`
 * (`null` otherwise) so the header's role probe (`apps/web/.../auth/role-status.ts`)
 * gets role + badge counts in one round trip rather than chaining
 * `GET /api/admin/summary`. That second hop repeated the JWKS verify and the
 * `profiles` read, and its latency was the visible lag before the header's Admin
 * affordance appeared. `routes/admin-summary.ts` is unchanged in shape — it stays
 * the `/admin` SSR resolver's gate and the in-shell badge feed, and since
 * AECI-922 both endpoints read the SAME implementation
 * (`lib/admin-queue-counts.ts`), so the header badge and the console's Operations
 * badge cannot report different backlogs.
 *
 * That one probe also answers the vendor portal's door (`role === 'vendor_admin'`),
 * so a signed-in page load makes a single request here however many role-gated
 * affordances the header carries.
 *
 * ── "About you" (AECI-1296) ─────────────────────────────────────────────────────
 * `GET` and `PATCH` also carry the onboarding answers from the `profile_details`
 * and `profile_audiences` side tables (`docs/ACCOUNT_ONBOARDING_SPEC.md`). `PATCH`
 * writes them in the same `db.batch` as the `profiles` update and the one
 * `profile.updated` audit row. `ensureProfileRow` never writes them.
 *
 * That audit row names the About-you answers a request touched
 * (`metadata.about_you_fields`) and never holds their values (AECI-1869). Erasure
 * keeps audit rows, and the Privacy Policy promises the answers go with the
 * account. Rows written before the fix require the per-environment scrub in
 * `scripts/ops/2026-11-about-you-audit-scrub/`; its README tracks completion.
 * The row does keep `display_name`. Erasure clears it, with the other audit names
 * (`auditNameErasure`, AECI-2396).
 *
 * ── Erasure (DELETE), split across the identity seam ────────────────────────────
 * `profiles(id)` has seventeen inbound FKs (`AUTH_AND_RLS.md` §8); five are NO ACTION,
 * so they must be nulled before the profile delete. Three (`notification_preferences`,
 * `profile_details`, `profile_audiences`) cascade. The batch nulls the other fourteen.
 * Migration 0082 (AECI-1358) dropped an eighteenth, `vendor_entitlements.granted_by`.
 * Under D1 that erasure is ONE atomic `db.batch([...])` (null all 14 refs + the PII-free
 * `account.deleted` audit + delete the profile).
 * The `auth.users` row then goes via the GoTrue Admin API (seam #3,
 * `lib/supabase-admin.ts`) AFTER the batch commits — an HTTP call can't join the
 * D1 transaction. The D1 data erasure is the GDPR-load-bearing step; if the auth
 * delete fails it is logged (the orphaned auth row re-provisions a fresh empty
 * profile on next login) and does not fail the response.
 *
 * The `account.deleted` audit row MUST have `actorId: null` — the profile is
 * deleted in the same batch and `audit_log.actor_id` is NO ACTION.
 *
 * ── Two entry points, one erasure (AECI-2356) ───────────────────────────────────
 * The erasure lives in `runAccountErasure`. `DELETE /api/account` calls it for the
 * signed-in person. `POST /api/admin/users/:id/erase` (`routes/admin-user-erasure.ts`)
 * calls it when an operator erases a banned account at the person's request: a
 * banned session never reaches this route. That caller names the admin as the
 * audit actor and adds a guard and the ban's closure to the same batch. Any new
 * erasure statement goes in `erasureStatements`, so both callers get it.
 *
 * ── A vendor's last seat freezes the record (AECI-1106, AECI-1415) ────────────
 * A `vendor_admin` seat IS a `profiles` row, so erasing it is a seat loss, the same
 * as the admin revoke. When the erased seat leaves the vendor with no unbanned seat,
 * `planOwnerSeatLapse` joins the erasure batch and moves the owner contests to AECi,
 * stamped. Ownership, `maintained_by` and `claimed_at` stay: seat loss never hands
 * records back (ruled 2026-10-19, ADR 0042). The rows and audit set are the
 * revoke's (`STAGE_2_ATTESTATIONS_SPEC.md` §13.9). Their audit and transition
 * actor is `null`, for the reason above. The race guards sit straight after the
 * profile delete. A lost race re-plans and retries a bounded number of times
 * rather than failing the erasure.
 */

import {
  ApiErrorCode,
  CompanySizeSchema,
  CompanyTypeSchema,
  ProfilePrimaryRoleSchema,
  UpdateAccountSchema,
  normalizeFoundVia,
  storedFoundVia,
} from '@aeci/shared';
import type {
  AccountProfileDetails,
  AccountProfileResponse,
  DeleteAccountResponse,
  OnboardingState,
  UpdateAccountInput,
} from '@aeci/shared';
import { type AuditLogEntry } from '@aeci/shared/audit-log';
import type { WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, asc, eq, inArray, isNotNull, or, sql, type SQLWrapper } from 'drizzle-orm';
import type { Context } from 'hono';
import type { ZodType } from 'zod';

import { getDb, type Db, type DbContext } from '../db/client';
import { forwardAuditBatch } from '../lib/moderation-forward';
import {
  auditLog,
  billingAccounts,
  claimThreadAcknowledgments,
  claimAeciCorrections,
  claimThreadMessages,
  dmcaNotices,
  feedback,
  integrationFieldChallenges,
  syncServicePairContests,
  syncServicePairVetoes,
  syncServiceVetoObjections,
  integrationMoveRequests,
  licenseReleaseRequests,
  licenses,
  listingRequests,
  mailingList,
  productProposals,
  profileAudiences,
  profileDetails,
  profiles,
  requestConfirmations,
  claimOffers,
  reviewResponses,
  reviewUpdates,
  reviews,
  taxonomyAudiences,
  userActivityDaily,
  vendorRequests,
  vendorSeatInvites,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import { logToPosthog, submitCount } from '../posthog';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { json } from '../http';
import { readAdminQueueCounts, type AdminQueueCounts } from '../lib/admin-queue-counts';
import { auditActorType, type AuthzVariables } from '../lib/authz';
import { bannedAccountMessage } from '../lib/ban-message';
import { auditInsert, type BatchStmt, type BatchTuple } from '../lib/audit';
import { VENDOR_ADMIN_ROLE } from '../lib/claimed-vendors';
import { stackErasureStatements } from '../lib/my-stack';
import { purgeTags } from './vendor-shared';
import { sendAccountDeletionEmail } from '../lib/email';
import { writeDb, type DbFactory } from '../lib/handler-utils';
import {
  deleteAuthUser as deleteAuthUserDefault,
  type DeleteAuthUserResult,
} from '../lib/supabase-admin';
import {
  isSeatsChangedError,
  CLAIM_END_CAUSES,
  planOwnerSeatLapse,
  seatLossOutcome,
  seatRaceSentinels,
  seatsChangedError,
  type HandbackBatch,
  type SeatLossOutcome,
} from '../lib/vendor-handback';
import { abortIf, runBatch } from '../db/batch';
import { jsonExtract, jsonReplace, jsonSet, jsonType, jsonValid } from '../db/dialect';

type AuthContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

async function parseJsonBody<T>(c: AuthContext, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'MALFORMED_REQUEST', 'Request body is not valid JSON');
  }
  return schema.parse(raw);
}

// ─── Account state read (GET + PATCH) ──────────────────────────────────────────

/** Everything the account read shapes report from D1 for one user. */
interface AccountState {
  displayName: string | null;
  listingViewPreference: 'cards' | 'table' | null;
  details: AccountProfileDetails;
  onboarding: OnboardingState;
}

/**
 * The profile, its "About you" row and its audience ids, in ONE batch. A
 * missing `profile_details` row reads as all-null details and `pending`.
 *
 * A stored enum value the current build does not know reads as `null` rather
 * than failing the read. The columns carry no CHECK (the lists live in Zod), so
 * a value retired from a list must not break every later account read.
 */
async function readAccountState(db: DbContext['db'], userId: string): Promise<AccountState> {
  const [profileRows, audienceRows] = await runBatch(db, [
    db
      .select({
        displayName: profiles.displayName,
        listingViewPreference: profiles.listingViewPreference,
        companyType: profileDetails.companyType,
        companySize: profileDetails.companySize,
        primaryRole: profileDetails.primaryRole,
        firmName: profileDetails.firmName,
        linkedinUrl: profileDetails.linkedinUrl,
        onboardingCompletedAt: profileDetails.onboardingCompletedAt,
        onboardingSkippedAt: profileDetails.onboardingSkippedAt,
        foundVia: profileDetails.foundVia,
        foundViaDetail: profileDetails.foundViaDetail,
      })
      .from(profiles)
      .leftJoin(profileDetails, eq(profileDetails.profileId, profiles.id))
      .where(eq(profiles.id, userId)),
    db
      .select({ audienceId: profileAudiences.audienceId })
      .from(profileAudiences)
      .where(eq(profileAudiences.profileId, userId))
      // Id order: a stable wire order, not a display order. The client renders
      // names from the audience list it already holds.
      .orderBy(asc(profileAudiences.audienceId)),
  ]);
  const row = profileRows[0];
  return {
    displayName: row?.displayName ?? null,
    listingViewPreference: row?.listingViewPreference ?? null,
    details: {
      company_type: CompanyTypeSchema.safeParse(row?.companyType).data ?? null,
      company_size: CompanySizeSchema.safeParse(row?.companySize).data ?? null,
      primary_role: ProfilePrimaryRoleSchema.safeParse(row?.primaryRole).data ?? null,
      firm_name: row?.firmName ?? null,
      linkedin_url: row?.linkedinUrl ?? null,
      audience_ids: audienceRows.map((a) => a.audienceId),
      // AECI-2208. An off-vocabulary channel reads as `null`, and so does its detail.
      found_via: storedFoundVia(row?.foundVia),
      found_via_detail: storedFoundVia(row?.foundVia) ? (row?.foundViaDetail ?? null) : null,
    },
    onboarding: row?.onboardingCompletedAt
      ? 'completed'
      : row?.onboardingSkippedAt
        ? 'skipped'
        : 'pending',
  };
}

/** The account read shape for a session and its D1 state. */
async function accountBody(
  db: DbContext['db'],
  session: AuthzVariables['auth'],
  state: AccountState,
): Promise<AccountProfileResponse> {
  return {
    user_id: session.userId,
    email: session.email ?? null,
    display_name: state.displayName,
    listing_view_preference: state.listingViewPreference,
    role: session.role,
    ...(await queueCountsForSession(db, session.role)),
    details: state.details,
    onboarding: state.onboarding,
    suggested_display_name: session.fullName ?? null,
  };
}

// ─── GET /api/account ─────────────────────────────────────────────────────────

export function createGetAccountHandler(
  dbFor: DbFactory = getDb,
): (c: AuthContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const { db } = dbFor(c.env);
    return json(await accountBody(db, session, await readAccountState(db, session.userId)));
  };
}

/** The three counts as the account shapes carry them: real numbers for an admin,
 *  `null` for everyone else. Never a mix — a `0` here means an empty queue, and a
 *  `null` means "you are not an operator", which is a different fact. */
type AccountQueueCounts = {
  [K in keyof AdminQueueCounts]: number | null;
};

/** What a non-admin gets. Spread verbatim so the three keys are always present
 *  on the wire and a consumer never has to tell `undefined` from `null`. */
const NO_QUEUE_COUNTS: AccountQueueCounts = {
  pending_reviews: null,
  pending_requests: null,
  pending_claims: null,
  pending_reindex: null,
  pending_contests: null,
  pending_review_responses: null,
  pending_review_updates: null,
};

/**
 * The Operations queue counts for the header badge (AECI-617, widened to three
 * by AECI-922) — the same aggregates `routes/admin-summary.ts` serves, through
 * the same `lib/admin-queue-counts.ts` implementation, folded into the account
 * read so `AdminStatus` resolves role + counts in ONE round trip. Returns `null`s
 * for a non-admin without touching either table, so the extra columns cost a
 * reviewer nothing and leak no moderation state.
 *
 * `session.role` is the DB-refetched role from `requireAuth()` (`lib/authz.ts`
 * re-reads it every request per `AUTH_AND_RLS.md` §4.5), NOT a client claim — so
 * gating on it here is as trustworthy as the `requireAdmin()` gate itself.
 */
async function queueCountsForSession(
  db: DbContext['db'],
  role: string,
): Promise<AccountQueueCounts> {
  if (role !== 'admin') return NO_QUEUE_COUNTS;
  return readAdminQueueCounts(db);
}

// ─── PATCH /api/account ────────────────────────────────────────────────────────

/**
 * The "About you" answers (AECI-1296) whose VALUES never enter an audit row
 * (AECI-1869). The `profile.updated` row lists which of them a request touched in
 * `metadata.about_you_fields`. The ops scrub
 * (`scripts/ops/2026-11-about-you-audit-scrub/apply.sql`) removes the first six
 * keys from rows written before the fix, so those six must stay equal to its list.
 * `found_via_detail` (AECI-2208) came after the fix, so no row ever held its value
 * and the scrub does not need it.
 *
 * `found_via` is deliberately NOT in this list (AECI-2208, Chris's ruling 1 of
 * 2026-11-26). It is the one About-you answer whose value the audit row keeps: the
 * channel enum, or `null`, goes in the before/after state. Its follow-up text
 * never does, because audit rows are forwarded to PostHog Logs (`ANALYTICS.md`
 * §11b). The Privacy Policy's Retention list says the audit record keeps the
 * channel.
 */
export const ABOUT_YOU_AUDIT_KEYS = [
  'company_type',
  'company_size',
  'primary_role',
  'firm_name',
  'linkedin_url',
  'audience_ids',
  'found_via_detail',
] as const;

/** The `profile_details` columns a PATCH may carry, wire key → Drizzle key. */
const DETAIL_FIELDS = [
  ['company_type', 'companyType'],
  ['company_size', 'companySize'],
  ['primary_role', 'primaryRole'],
  ['firm_name', 'firmName'],
  ['linkedin_url', 'linkedinUrl'],
] as const satisfies ReadonlyArray<
  readonly [
    keyof AccountProfileDetails & keyof UpdateAccountInput,
    keyof typeof profileDetails.$inferInsert,
  ]
>;

/**
 * 400 unless every id names a real `taxonomy_audiences` row. Read before the
 * batch, so an unknown id fails with a clear error instead of an FK abort
 * halfway through the write.
 */
async function assertAudiencesExist(db: DbContext['db'], ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const found = await db
    .select({ id: taxonomyAudiences.id })
    .from(taxonomyAudiences)
    .where(inArray(taxonomyAudiences.id, [...ids]));
  const known = new Set(found.map((row) => row.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new ApiError(400, ApiErrorCode.VALIDATION_FAILED, 'Unknown audience id', {
      field: 'audience_ids',
      details: { unknown },
    });
  }
}

export function createUpdateAccountHandler(
  dbFor: DbFactory = getDb,
): (c: AuthContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const payload = await parseJsonBody(c, UpdateAccountSchema);
    const { db } = writeDb(c, dbFor);

    // Replace-set semantics: a repeated id is one pick, not a PK conflict.
    const audienceIds =
      payload.audience_ids === undefined ? undefined : [...new Set(payload.audience_ids)];
    if (audienceIds) await assertAudiencesExist(db, audienceIds);

    const before = await readAccountState(db, userId);
    const now = new Date().toISOString();

    // Present-key semantics (the schema guarantees at least one key): only the
    // fields the PATCH actually carries are written, so a listing-page toggle
    // click can persist `listing_view_preference` alone without re-sending the
    // display name — and an account-form save can't clobber the remembered
    // view with a stale client copy it never held.
    const updates: {
      displayName?: string | null;
      listingViewPreference?: 'cards' | 'table' | null;
    } = {};
    if (payload.display_name !== undefined) updates.displayName = payload.display_name;
    if (payload.listing_view_preference !== undefined)
      updates.listingViewPreference = payload.listing_view_preference;

    // The audit mirrors exactly the touched keys, with their before-values —
    // an untouched field never appears (so a toggle click doesn't log a no-op
    // display_name change).
    const beforeState: Record<string, unknown> = {};
    const afterState: Record<string, unknown> = {};
    if (payload.display_name !== undefined) {
      beforeState.display_name = before.displayName;
      afterState.display_name = payload.display_name;
    }
    if (payload.listing_view_preference !== undefined) {
      beforeState.listing_view_preference = before.listingViewPreference;
      afterState.listing_view_preference = payload.listing_view_preference;
    }

    // "About you" (AECI-1296): the `profile_details` upsert, same present-key rule.
    // The audit names each touched answer but never holds its value (AECI-1869):
    // erasure keeps audit rows, and the answers must go with the account.
    const detailUpdates: Partial<typeof profileDetails.$inferInsert> = {};
    const aboutYouFields: (typeof ABOUT_YOU_AUDIT_KEYS)[number][] = [];
    for (const [wire, column] of DETAIL_FIELDS) {
      const value = payload[wire];
      if (value === undefined) continue;
      detailUpdates[column] = value;
      aboutYouFields.push(wire);
    }
    if (payload.onboarding !== undefined) {
      if (payload.onboarding === 'completed') detailUpdates.onboardingCompletedAt = now;
      else detailUpdates.onboardingSkippedAt = now;
      beforeState.onboarding = before.onboarding;
      afterState.onboarding = payload.onboarding;
    }
    if (audienceIds !== undefined) aboutYouFields.push('audience_ids');
    // "How did you find us?" (AECI-2208, `docs/ANALYTICS.md` §11b). The pair moves
    // together: normalised, then both columns written, so a stale detail never
    // outlives its channel. The AECI-1869 carve-out (ruling 1, see
    // `ABOUT_YOU_AUDIT_KEYS`): the CHANNEL is audited by value. The detail column is
    // only named, never valued, like every other answer here.
    if (payload.found_via !== undefined) {
      const answer = normalizeFoundVia(payload);
      detailUpdates.foundVia = answer.foundVia;
      detailUpdates.foundViaDetail = answer.foundViaDetail;
      beforeState.found_via = before.details.found_via;
      afterState.found_via = answer.foundVia;
      aboutYouFields.push('found_via_detail');
    }

    const hasState = Object.keys(beforeState).length > 0;
    const auditEntry: AuditLogEntry = {
      actorId: userId,
      actorType: auditActorType(session),
      action: 'profile.updated',
      entityType: 'profile',
      entityId: userId,
      // Only About-you answers touched: nothing to record but their names.
      beforeState: hasState ? beforeState : undefined,
      afterState: hasState ? afterState : undefined,
      metadata:
        aboutYouFields.length > 0
          ? { source: 'account', about_you_fields: aboutYouFields }
          : { source: 'account' },
    };

    const stmts: BatchStmt[] = [];
    if (Object.keys(updates).length > 0) {
      stmts.push(db.update(profiles).set(updates).where(eq(profiles.id, userId)));
    }
    if (Object.keys(detailUpdates).length > 0) {
      stmts.push(
        db
          .insert(profileDetails)
          .values({ profileId: userId, ...detailUpdates })
          .onConflictDoUpdate({
            target: profileDetails.profileId,
            // `$onUpdate` does not fire inside an upsert's SET, so stamp it here.
            set: { ...detailUpdates, updatedAt: now },
          }),
      );
    }
    if (audienceIds !== undefined) {
      stmts.push(db.delete(profileAudiences).where(eq(profileAudiences.profileId, userId)));
      if (audienceIds.length > 0) {
        stmts.push(
          db
            .insert(profileAudiences)
            .values(audienceIds.map((audienceId) => ({ profileId: userId, audienceId }))),
        );
      }
    }
    stmts.push(auditInsert(db, auditEntry));

    await runBatch(db, stmts as BatchTuple);

    forwardAuditBatch(c, [auditEntry], [], 'account');

    // Read back rather than merge by hand: the response then reports what D1
    // holds, including the derived onboarding state.
    return json(await accountBody(db, session, await readAccountState(db, userId)));
  };
}

// ─── DELETE /api/account (GDPR erasure) ────────────────────────────────────────

/** Attempts at the erasure batch when the AECI-989 seat guards abort it. */
export const ERASURE_SEAT_ATTEMPTS = 3;

/** What the erasure of a `vendor_admin` seat does to its vendor (AECI-1106). */
interface ErasureSeatPlan {
  vendorId: string;
  outcome: SeatLossOutcome;
  /** The seat lapse. `null` while an unbanned seat remains. */
  follow: HandbackBatch | null;
}

/**
 * `null` unless the profile being erased is a `vendor_admin` seat on a vendor.
 * Otherwise the same decision the admin revoke makes (`routes/admin-vendors.ts`):
 * no unbanned seat left moves the owner's contests to AECi, stamped, and an
 * unbanned seat left changes nothing. Nothing is handed back (AECI-1415). A
 * self-erased user is never banned, because `requireAuth()` rejects a banned
 * session. An operator erasure (AECI-2356) erases only a banned seat, which
 * `seatLossOutcome` already excludes, so the decision is about the other seats; a
 * vendor that already lapsed re-plans to a no-op. Read fresh on every attempt, so a
 * retry plans against the seats a lost race left behind.
 */
async function planErasureSeatLoss(
  db: DbContext['db'],
  userId: string,
  actor: ErasureActor,
  source: ErasureSource,
): Promise<ErasureSeatPlan | null> {
  const profile = await db.query.profiles.findFirst({
    columns: { role: true, vendorId: true },
    where: eq(profiles.id, userId),
  });
  if (!profile || profile.role !== VENDOR_ADMIN_ROLE || !profile.vendorId) return null;
  const vendorId = profile.vendorId;
  const outcome = await seatLossOutcome(db, vendorId, userId);
  const params = {
    vendorId,
    actorId: actor.id,
    actorType: actor.type,
    now: new Date().toISOString(),
    source,
    claimEndCause: CLAIM_END_CAUSES.accountErased,
  };
  const follow = outcome === 'none' ? null : await planOwnerSeatLapse(db, params);
  return { vendorId, outcome, follow };
}

/**
 * What happened to the `auth.users` row after an erasure (seam #3, AECI-531).
 *
 * `skipped_no_creds` and `failed` both leave the person's sign-in identity behind
 * after their D1 data is gone. Until AECI-531 a skip reported `ok: true` and logged
 * nothing, so every erasure made before AECI-530 provisioned the key left an
 * orphan that no signal could find (`AUTH_AND_RLS.md` §8 step 4).
 */
export type AuthDeleteOutcome =
  | 'deleted'
  | 'already_gone'
  | 'skipped_no_creds'
  | 'failed'
  | 'skipped_non_production';

/**
 * Whether this tier may delete the `auth.users` row on erasure (AECI-1468).
 *
 * One Supabase auth project backs every tier (ADR 0017). A staging or demo erasure
 * that deleted the row would delete the sign-in a production `profiles` row still
 * uses, and a new sign-in mints a new id, so that profile would be stranded. Only
 * production deletes it. Every other tier, and an unset `ENV`, erases D1 only and
 * keeps the shared login (`AUTH_AND_RLS.md` §8 step 4).
 */
export function erasesSharedAuthIdentity(env: Env): boolean {
  return env.ENV === 'production';
}

export function authDeleteOutcome(result: DeleteAuthUserResult): AuthDeleteOutcome {
  if (result.skipped) return 'skipped_no_creds';
  if (!result.ok) return 'failed';
  return result.status === 404 ? 'already_gone' : 'deleted';
}

/**
 * The four AECI-1063 erasure statements: null `found_via_detail` (keep `found_via`)
 * on each table that stores the answer beside an address equal to `email`
 * (lowercased by the caller). Rows with no detail are left untouched.
 */
export function foundViaDetailErasure(db: Db, email: string): BatchStmt[] {
  return [
    db
      .update(mailingList)
      .set({ foundViaDetail: null })
      .where(
        and(sql`lower(${mailingList.email}) = ${email}`, isNotNull(mailingList.foundViaDetail)),
      ),
    db
      .update(feedback)
      .set({ foundViaDetail: null })
      .where(and(sql`lower(${feedback.email}) = ${email}`, isNotNull(feedback.foundViaDetail))),
    db
      .update(vendorRequests)
      .set({ foundViaDetail: null })
      .where(
        and(
          sql`lower(${vendorRequests.submitterEmail}) = ${email}`,
          isNotNull(vendorRequests.foundViaDetail),
        ),
      ),
    db
      .update(listingRequests)
      .set({ foundViaDetail: null })
      .where(
        and(
          sql`lower(${listingRequests.submitterEmail}) = ${email}`,
          isNotNull(listingRequests.foundViaDetail),
        ),
      ),
  ];
}

/**
 * AECI-2396 (Chris's ruling 3 of 2026-12-06): the audit keys that can hold the person's
 * name, cleared on erasure. Every row is kept; only these values become JSON `null`.
 * `scripts/audit-name-scrub.ts` (the Postgres port of `scripts/ops/2026-12-audit-name-scrub/`)
 * clears the same keys on accounts deleted before this change, so the two lists must stay
 * equal (`audit-name-scrub.spec.ts`).
 *
 * - Rows about the profile (`entity_type = 'profile'`): `display_name` in either state
 *   (`profile.updated`), and `metadata.seatName` (`notification.sent` for a seat AECi
 *   revoked, `routes/admin-vendors.ts`).
 * - `vendor_claim.granted` rows naming the seat in `metadata.seat_user_id`:
 *   `seat_display_name` in either state (`lib/vendor-grant.ts`).
 */
export const AUDIT_NAME_KEYS = {
  profileStates: '$.display_name',
  profileMetadata: '$.seatName',
  grantStates: '$.seat_display_name',
} as const;

/** `metadata.names_cleared` on a row whose names an erasure cleared. */
export const NAMES_CLEARED_BY_ERASURE = 'erasure';

/**
 * The two AECI-2396 statements: clear the person's name from the audit rows that hold
 * it, keeping every row. Only rows that hold a text value are touched, and each gets
 * `metadata.names_cleared`. `jsonReplace` changes a key only where it exists, so
 * the other keys and a NULL state are left as they are. The cleared key holds JSON
 * `null`: a JS `null` operand, since `to_jsonb(NULL)` has no type on Postgres.
 */
export function auditNameErasure(db: Db, userId: string): BatchStmt[] {
  const { profileStates, profileMetadata, grantStates } = AUDIT_NAME_KEYS;
  type JsonColumn =
    | typeof auditLog.beforeState
    | typeof auditLog.afterState
    | typeof auditLog.metadata;
  // A value written by hand that is not a JSON object is left as it is. Postgres
  // `jsonb_set` throws "cannot set path in scalar" on a scalar or an array, which
  // `isSeatsChangedError` would read as a lost seat race, and the erasure would fail.
  // (`jsonb` holds no malformed JSON, so the D1 `json_valid` guard became this one.) A
  // path read on a scalar is NULL, not an error, so the WHERE needs no guard.
  const isObject = (column: SQLWrapper) => sql`${jsonType(column)} = 'object'`;
  const holdsText = (column: JsonColumn, path: string) =>
    sql`(CASE WHEN ${jsonValid(column)} THEN ${jsonType(column, sql`${path}`)} END) = 'text'`;
  const cleared = (column: JsonColumn, path: string) =>
    sql`CASE WHEN ${isObject(column)} THEN ${jsonReplace(column, sql`${path}`, null)} ELSE ${column} END`;
  const meta = auditLog.metadata;
  const metaOrEmpty = sql`coalesce(${meta}, '{}')`;
  const marked = jsonSet(metaOrEmpty, [['$.names_cleared', NAMES_CLEARED_BY_ERASURE]]);
  const markedValid = sql`CASE WHEN ${isObject(metaOrEmpty)} THEN ${marked} ELSE ${meta} END`;
  return [
    db
      .update(auditLog)
      .set({
        beforeState: cleared(auditLog.beforeState, profileStates),
        afterState: cleared(auditLog.afterState, profileStates),
        metadata: sql`CASE WHEN ${isObject(metaOrEmpty)} THEN ${jsonReplace(marked, sql`${profileMetadata}`, null)} ELSE ${meta} END`,
      })
      .where(
        and(
          eq(auditLog.entityType, 'profile'),
          eq(auditLog.entityId, userId),
          or(
            holdsText(auditLog.beforeState, profileStates),
            holdsText(auditLog.afterState, profileStates),
            holdsText(meta, profileMetadata),
          ),
        ),
      ),
    db
      .update(auditLog)
      .set({
        beforeState: cleared(auditLog.beforeState, grantStates),
        afterState: cleared(auditLog.afterState, grantStates),
        metadata: markedValid,
      })
      .where(
        and(
          eq(auditLog.action, 'vendor_claim.granted'),
          sql`(CASE WHEN ${jsonValid(meta)} THEN ${jsonExtract(meta, '$.seat_user_id')} END) = ${userId}`,
          or(
            holdsText(auditLog.beforeState, grantStates),
            holdsText(auditLog.afterState, grantStates),
          ),
        ),
      ),
  ];
}

/** Who an erasure is attributed to: `null` when the person erased themselves. */
export interface ErasureActor {
  id: string | null;
  type: AuditLogEntry['actorType'];
}

/** `metadata.source` on the erasure's audit rows: self-service or an operator. */
export type ErasureSource = 'account' | 'admin';

/**
 * One erasure request. Both entry points build one and hand it to
 * {@link runAccountErasure}, so `DELETE /api/account` and the operator erasure
 * (`POST /api/admin/users/:id/erase`, AECI-2356) run the same statements.
 */
export interface AccountErasureRequest {
  userId: string;
  /** The person's sign-in address, for the address-matched statements and the
   *  confirmation email. `undefined` leaves those statements out. */
  email: string | undefined;
  /** The `account.deleted` row. Its actor must not be `userId`: the profile is
   *  deleted in the same batch and `audit_log.actor_id` is NO ACTION. */
  auditEntry: AuditLogEntry;
  /** The seat lapse's actor and source (AECI-1106). */
  actor: ErasureActor;
  source: ErasureSource;
  /** Guards placed first in the batch. A guard that aborts rolls back everything. */
  leadStmts?: (db: Db) => BatchStmt[];
  /** Extra writes placed after the erasure, in the same batch. */
  tailStmts?: (db: Db) => BatchStmt[];
  /** Workflow transitions the tail writes, for the post-commit forward. */
  tailTransitions?: readonly WorkflowTransitionEntry[];
  /**
   * Classifies a batch failure before the seat-race retry sees it. Throw to
   * answer with your own error. Return to let the seat logic decide. Needed
   * because every `json()` sentinel fails with the same "malformed JSON" error.
   */
  onBatchError?: (error: unknown) => Promise<void>;
}

/**
 * Every statement of the erasure, in order, ending with the audit row and the
 * profile delete (`AUTH_AND_RLS.md` §8). Built fresh per attempt. Exported for the
 * restore replay (`scripts/account-erase.ts`, AECI-2463), so a replayed erasure
 * removes exactly what the app's erasure removes. A new erasure statement goes here
 * and both get it.
 */
export function erasureStatements(
  db: Db,
  userId: string,
  email: string | undefined,
  auditEntry: AuditLogEntry,
): BatchStmt[] {
  // One atomic unit: null every inbound reference (five NO ACTION + the ten SET NULL
  // refs — `reviews.reviewer_id`, `vendor_seat_invites.invited_by_id`, the five
  // contest/protest columns, the two reply columns and the thread message author
  // (AECI-1536) — made explicit), plus the two no-FK actor columns
  // `billing_accounts.created_by` and `licenses.granted_by`, plus any
  // `billing_accounts.billing_email` equal to the person's address → PII-free audit
  // → delete the profile.
  //
  // `page_views` is deliberately absent (AECI-585 / §13 D7). It used to be nulled
  // here, but `page_views.user_id` was never written by any code path and has now
  // been dropped along with `session_id` and `profile_role`. That strengthens this
  // handler rather than weakening it: the table can no longer hold user linkage at
  // all, so there is nothing here to erase (`AUTH_AND_RLS.md` §8).
  return [
    db
      .update(reviews)
      // Stamp `anonymized_at` in the same statement that nulls the reviewer ref
      // so the pair is atomic — a null `reviewer_id` always carries its
      // anonymization timestamp (the §23.1 / AECI-241 data-quality invariant).
      // Also null the free-text `reviewer_firm` (AECI-284): the firm is more
      // identifying than the generic role enum, so erasure clears it (and it
      // drops out of the contributing-firms count).
      .set({ reviewerId: null, reviewerFirm: null, anonymizedAt: new Date().toISOString() })
      .where(eq(reviews.reviewerId, userId)),
    db.update(reviews).set({ moderatedBy: null }).where(eq(reviews.moderatedBy, userId)),
    db
      .update(vendorRequests)
      .set({ resolvedById: null })
      .where(eq(vendorRequests.resolvedById, userId)),
    db
      .update(workflowInstances)
      .set({ initiatedBy: null })
      .where(eq(workflowInstances.initiatedBy, userId)),
    db
      .update(workflowTransitions)
      .set({ actorId: null })
      .where(eq(workflowTransitions.actorId, userId)),
    db.update(auditLog).set({ actorId: null }).where(eq(auditLog.actorId, userId)),
    // AECI-2396 (ruling 3 of 2026-12-06): the person's name leaves the audit record.
    // The rows stay: the Privacy Policy and rulings 55 and 60 depend on them.
    ...auditNameErasure(db, userId),
    // AECI-1350: two actor columns with NO FK to `profiles`, so SQLite would leave
    // the erased id on them and nothing else would clear it. Nulled here for the
    // same reason `user_activity_daily` is deleted: erasure must leave no linkage.
    // The ACCOUNT and the LICENSE survive (they are the vendor's commercial
    // record), and `updated_at` is pinned to itself so `$onUpdate` does not make
    // an erasure look like a commercial change.
    db
      .update(billingAccounts)
      .set({ createdBy: null, updatedAt: sql`${billingAccounts.updatedAt}` })
      .where(eq(billingAccounts.createdBy, userId)),
    db
      .update(licenses)
      .set({ grantedBy: null, updatedAt: sql`${licenses.updatedAt}` })
      .where(eq(licenses.grantedBy, userId)),
    // AECI-1389 (ruling 2026-10-16): a billing email equal to the erased person's
    // address is personal data on a vendor's record, so it is nulled. Any vendor's
    // account, not only the person's own seat: an owner may name anyone. The
    // ACCOUNT survives; an owner sets a new address on the Billing tab. Matched
    // case-insensitively (the writer stores it lower-cased, the JWT may not).
    // `updated_at` pinned, as above. No session email, nothing to match.
    ...(email
      ? [
          db
            .update(billingAccounts)
            .set({ billingEmail: null, updatedAt: sql`${billingAccounts.updatedAt}` })
            .where(sql`lower(${billingAccounts.billingEmail}) = ${email.trim().toLowerCase()}`),
        ]
      : []),
    // AECI-1435: the person's pending claim and listing confirmations. A pending row
    // holds the typed address and the whole request body, and nothing about it is
    // anyone else's record, so it is deleted, not nulled. Matched on the stored
    // lowercased address. No session email, nothing to match.
    ...(email
      ? [
          db
            .delete(requestConfirmations)
            .where(eq(requestConfirmations.submitterEmail, email.trim().toLowerCase())),
        ]
      : []),
    // AECI-2428: claim offers made for this address. An offer holds the address and the
    // company it was for, and the privacy policy keeps it only with the claim it led to.
    // Deleted, not nulled: a claim it led to keeps `claim_offer_id`, which has no FK.
    ...(email
      ? [db.delete(claimOffers).where(eq(claimOffers.email, email.trim().toLowerCase()))]
      : []),
    // AECI-1063 (ruling 2026-10-29, `docs/ANALYTICS.md` §11b): the free-text answer
    // to "How did you find AEC Integrations?" is the person's own words, so it is
    // nulled on every row whose address is theirs. The channel enum stays, so the
    // counts survive. Matched case-insensitively: these columns keep the address as
    // typed. No session email, nothing to match.
    ...(email ? foundViaDetailErasure(db, email.trim().toLowerCase()) : []),
    // AECI-1373: the two actor columns of an early-unassign request, no FK either.
    // The REQUEST survives (the vendor's commercial record); only who asked and who
    // decided are severed. `updated_at` pinned, as above.
    db
      .update(licenseReleaseRequests)
      .set({ requestedBy: null, updatedAt: sql`${licenseReleaseRequests.updatedAt}` })
      .where(eq(licenseReleaseRequests.requestedBy, userId)),
    db
      .update(licenseReleaseRequests)
      .set({ decidedBy: null, updatedAt: sql`${licenseReleaseRequests.updatedAt}` })
      .where(eq(licenseReleaseRequests.decidedBy, userId)),
    // AECI-1416: the deciding owner seat of a product proposal, no FK either. The
    // PROPOSAL survives (the vendor's record of what AECi sent it); only who decided
    // it is severed. `updated_at` pinned, as above.
    db
      .update(productProposals)
      .set({ decidedBy: null, updatedAt: sql`${productProposals.updatedAt}` })
      .where(eq(productProposals.decidedBy, userId)),
    // AECI-664: another of the sixteen (`AUTH_AND_RLS.md` §8), same treatment and same
    // reason. The INVITE survives its sender's erasure — a pending invite is the
    // invitee's to redeem, and deleting it would silently break a colleague's link
    // because someone else closed their account. Only the sender's link is severed.
    db
      .update(vendorSeatInvites)
      .set({ invitedById: null })
      .where(eq(vendorSeatInvites.invitedById, userId)),
    // AECI-1008: two more of the sixteen, both `ON DELETE SET NULL` and nulled
    // explicitly for the same reason. The CONTEST survives: it is a vendor's
    // record, not the person's. Only who filed or decided it is severed.
    db
      .update(integrationFieldChallenges)
      .set({ submittedBy: null })
      .where(eq(integrationFieldChallenges.submittedBy, userId)),
    db
      .update(integrationFieldChallenges)
      .set({ decidedBy: null })
      .where(eq(integrationFieldChallenges.decidedBy, userId)),
    // AECI-1009: three more on the same row, under the same rule. The PROTEST
    // survives; only who filed, replied to or decided it is severed.
    db
      .update(integrationFieldChallenges)
      .set({ protestedBy: null })
      .where(eq(integrationFieldChallenges.protestedBy, userId)),
    db
      .update(integrationFieldChallenges)
      .set({ protestRepliedBy: null })
      .where(eq(integrationFieldChallenges.protestRepliedBy, userId)),
    db
      .update(integrationFieldChallenges)
      .set({ protestDecidedBy: null })
      .where(eq(integrationFieldChallenges.protestDecidedBy, userId)),
    // AECI-2042: the Sync Service pair reports and vetoes, under the same rule. Each
    // column is `ON DELETE SET NULL` and nulled here too. The report and the veto
    // survive: they are the vendor's record. A veto stays in force, because a seat
    // leaving does not withdraw its company's decision.
    db
      .update(syncServicePairContests)
      .set({ submittedBy: null })
      .where(eq(syncServicePairContests.submittedBy, userId)),
    db
      .update(syncServicePairContests)
      .set({ decidedBy: null })
      .where(eq(syncServicePairContests.decidedBy, userId)),
    db
      .update(syncServicePairContests)
      .set({ protestedBy: null })
      .where(eq(syncServicePairContests.protestedBy, userId)),
    db
      .update(syncServicePairContests)
      .set({ protestDecidedBy: null })
      .where(eq(syncServicePairContests.protestDecidedBy, userId)),
    db
      .update(syncServicePairContests)
      .set({ protestRepliedBy: null })
      .where(eq(syncServicePairContests.protestRepliedBy, userId)),
    db
      .update(syncServicePairVetoes)
      .set({ filedBy: null })
      .where(eq(syncServicePairVetoes.filedBy, userId)),
    db
      .update(syncServicePairVetoes)
      .set({ endedBy: null })
      .where(eq(syncServicePairVetoes.endedBy, userId)),
    // AECI-2192: an objection to a removal, under the same rule. The objection
    // survives as the Sync Service's record.
    db
      .update(syncServiceVetoObjections)
      .set({ filedBy: null })
      .where(eq(syncServiceVetoObjections.filedBy, userId)),
    db
      .update(syncServiceVetoObjections)
      .set({ decidedBy: null })
      .where(eq(syncServiceVetoObjections.decidedBy, userId)),
    // AECI-2449 (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8): a move request, under the same
    // rule. Both columns are `ON DELETE SET NULL` and nulled here too. The request
    // survives: it is the vendor's record. `updated_at` is pinned to itself, so an erasure
    // does not look like a change to the request.
    db
      .update(integrationMoveRequests)
      .set({ profileId: null, updatedAt: sql`${integrationMoveRequests.updatedAt}` })
      .where(eq(integrationMoveRequests.profileId, userId)),
    db
      .update(integrationMoveRequests)
      .set({ decidedBy: null, updatedAt: sql`${integrationMoveRequests.updatedAt}` })
      .where(eq(integrationMoveRequests.decidedBy, userId)),
    // AECI-2139: AECi's flow corrections, under the same rule. The correction
    // survives: it is AECi's record of a public source, not the person's.
    db
      .update(claimAeciCorrections)
      .set({ createdBy: null })
      .where(eq(claimAeciCorrections.createdBy, userId)),
    db
      .update(claimAeciCorrections)
      .set({ retractedBy: null })
      .where(eq(claimAeciCorrections.retractedBy, userId)),
    // AECI-1175: two more, `ON DELETE SET NULL` and nulled explicitly under the
    // same rule. The REPLY survives: it is the vendor's record, not the person's
    // (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.11). `updated_at` is pinned to itself
    // so `$onUpdate` does not restamp it. On a pending reply it is the queue age
    // (`review_responses_status_updated_idx`), and an erasure must not reorder it.
    db
      .update(reviewResponses)
      .set({ authorProfileId: null, updatedAt: sql`${reviewResponses.updatedAt}` })
      .where(eq(reviewResponses.authorProfileId, userId)),
    db
      .update(reviewResponses)
      .set({ moderatedBy: null, updatedAt: sql`${reviewResponses.updatedAt}` })
      .where(eq(reviewResponses.moderatedBy, userId)),
    // AECI-1613: one more, `ON DELETE SET NULL` and nulled explicitly under the same
    // rule. The UPDATE survives, like the anonymized review it belongs to.
    // `updated_at` is pinned to itself so the vendor `reviews` cursor does not move.
    db
      .update(reviewUpdates)
      .set({ moderatedBy: null, updatedAt: sql`${reviewUpdates.updatedAt}` })
      .where(eq(reviewUpdates.moderatedBy, userId)),
    // AECI-1536 (`STAGE_2_ATTESTATIONS_SPEC.md` §15.5): one more, `ON DELETE SET
    // NULL` and nulled explicitly under the same rule. The MESSAGE survives with its
    // body and `author_vendor_id`: it is both companies' record, and the thread reads
    // "Former member of {Company}". The person's read markers are not deleted here:
    // `claim_thread_reads.profile_id` is `ON DELETE CASCADE`, like the other per-user
    // FK children (`profile_details`, `notification_preferences`), and goes with the
    // profile DELETE below.
    db
      .update(claimThreadMessages)
      .set({ authorProfileId: null })
      .where(eq(claimThreadMessages.authorProfileId, userId)),
    // AECI-1616 (§15.17): the acknowledging seat on a first-use acknowledgment, the
    // same rule. The row survives: it is the company's record that it accepted the
    // private-thread rules.
    db
      .update(claimThreadAcknowledgments)
      .set({ profileId: null })
      .where(eq(claimThreadAcknowledgments.profileId, userId)),
    // AECI-1208: the per-user service log is erased with the account
    // (`AUTH_AND_RLS.md` §8). It has no FK, so it is deleted explicitly. The
    // activity middleware never writes on this request, and both of its writers
    // gate on the profile existing, so a racing request cannot bring a row back.
    db.delete(userActivityDaily).where(eq(userActivityDaily.userId, userId)),
    // AECI-1665 (ruling 1A of 2026-11-17, `AUTH_AND_RLS.md` §8): a copyright notice or
    // counter-notice that names the account keeps its row, with the account cleared. It
    // is evidence for a copyright claim and is kept three years after it closes
    // (`DATABASE_SCHEMA.md` §8.14). No FK, so it is nulled explicitly. `updated_at`
    // moves, so an edit form opened before the erasure gets a 409 and reloads.
    db.update(dmcaNotices).set({ accountId: null }).where(eq(dmcaNotices.accountId, userId)),
    // AECI-2216 (`MY_STACK_SPEC.md` §11.1): the person's saved software list and its
    // groups, deleted explicitly before the audit row, not only by the `profiles`
    // cascade. Labels and products leave with the account.
    ...stackErasureStatements(db, userId),
    auditInsert(db, auditEntry),
    db.delete(profiles).where(eq(profiles.id, userId)),
  ];
}

/**
 * The erasure itself (AECI-202, AECI-2356). Runs the D1 batch with the seat-race
 * retry, then the production-only auth-user delete, the metric and error log, the
 * audit forward, the confirmation email and the claim-end purge. Returns what
 * happened to the `auth.users` row. Shared by both entry points: a copy would
 * drift the first time a new FK lands.
 */
export async function runAccountErasure(
  c: AuthContext,
  db: Db,
  deleteAuthUser: typeof deleteAuthUserDefault,
  req: AccountErasureRequest,
): Promise<AuthDeleteOutcome> {
  const { userId, auditEntry } = req;
  const email = req.email?.trim().toLowerCase() || undefined;

  // AECI-1106: a vendor seat's erasure is a seat loss. Plan it, then run the batch
  // with the AECI-989 race guards straight after the profile delete. A lost race
  // re-plans against the seats that are really there: an erasure must not fail
  // because a colleague's seat changed at the same moment (§8). Only a race lost
  // on every attempt answers 409, and nothing is written then.
  let seat: ErasureSeatPlan | null;
  for (let attempt = 1; ; attempt += 1) {
    seat = await planErasureSeatLoss(db, userId, req.actor, req.source);
    const stmts = [
      ...(req.leadStmts?.(db) ?? []),
      ...erasureStatements(db, userId, email, auditEntry),
      ...(seat
        ? [...seatRaceSentinels(db, seat.vendorId, seat.outcome), ...(seat.follow?.stmts ?? [])]
        : []),
      ...(req.tailStmts?.(db) ?? []),
    ];
    try {
      await runBatch(db, stmts as BatchTuple);
      break;
    } catch (error) {
      await req.onBatchError?.(error);
      if (!seat || !isSeatsChangedError(error)) throw error;
      if (attempt >= ERASURE_SEAT_ATTEMPTS) throw seatsChangedError();
    }
  }

  // Seam #3: delete the auth.users row over the GoTrue Admin API, on production
  // only. The login is shared across tiers (ADR 0017), so staging, demo and local
  // dev keep it and count `skipped_non_production`, a healthy outcome (AECI-1468).
  // The D1 data is already erased, so nothing here is fatal. On production a skip
  // or a failure leaves the sign-in identity behind, so both log at error and
  // every outcome is counted (AECI-531). The log carries the user id, the same id
  // the `account.deleted` audit row holds: it is the orphan list `docs/runbooks/alerts.md`
  // cleans up from. The metric carries no id. No email or display name goes to either.
  const authResult = erasesSharedAuthIdentity(c.env) ? await deleteAuthUser(c.env, userId) : null;
  const authOutcome: AuthDeleteOutcome = authResult
    ? authDeleteOutcome(authResult)
    : 'skipped_non_production';
  submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.account.erasure.auth_delete', 1, [
    `outcome:${authOutcome}`,
  ]);
  if (authResult && (authOutcome === 'skipped_no_creds' || authOutcome === 'failed')) {
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'error',
      message:
        authOutcome === 'skipped_no_creds'
          ? 'account.deleted: auth.users delete skipped, no service-role key (D1 data already erased)'
          : 'account.deleted: auth.users delete failed (D1 data already erased)',
      source: req.source,
      user_id: userId,
      outcome: authOutcome,
      status: authResult.status,
      reason: authResult.error,
    });
  }

  // §26.5 forward + the §11.1 deletion confirmation, fire-and-forget after the
  // erasure. The email fails open (absent key/email → silent skip) and never
  // affects the response — the data is already gone.
  // The seat lapse adds an audit row and a transition per contest, so the
  // forwards go in ONE request. One `fetch` per row ran past the Worker's
  // connection limit on a vendor with many contests (AECI-666, AECI-1112).
  const follow = seat?.follow ?? null;
  forwardAuditBatch(
    c,
    [auditEntry, ...(follow?.audits ?? [])],
    [...(follow?.transitions ?? []), ...(req.tailTransitions ?? [])],
    req.source,
  );
  c.executionCtx.waitUntil(sendAccountDeletionEmail(c, { to: req.email }));
  // AECI-1618: an erasure of the last seat ends the claim, so the listing's pages repaint.
  if (follow?.purgeTags.length) {
    c.executionCtx.waitUntil(purgeTags(c, follow.purgeTags, 'moderation'));
  }
  return authOutcome;
}

const SELF_ERASURE_BANNED_TOKEN = 'account-erasure-banned';

/**
 * AECI-2369: the self-deletion batch's first statement. `requireAuth()` read the
 * profile unbanned, but a ban can commit before the batch runs. Erasing then would
 * delete the ban with the profile, and the next sign-in would re-create an unbanned
 * profile. So the batch aborts if the profile is banned now. A profile that is
 * already gone passes, so a repeated `DELETE` stays a no-op.
 */
function selfErasureUnbannedGuard(db: Db, userId: string): BatchStmt {
  const banned = sql`EXISTS (SELECT 1 FROM ${profiles} WHERE ${profiles.id} = ${userId} AND ${profiles.bannedAt} IS NOT NULL)`;
  return abortIf(db, sql`${banned}`, SELF_ERASURE_BANNED_TOKEN);
}

export function createDeleteAccountHandler(
  dbFor: DbFactory = getDb,
  deleteAuthUser: typeof deleteAuthUserDefault = deleteAuthUserDefault,
): (c: AuthContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const { userId } = session;
    const { db } = writeDb(c, dbFor);
    const actorType = auditActorType(session);

    await runAccountErasure(c, db, deleteAuthUser, {
      userId,
      // Capture the recipient BEFORE erasure — the auth.users row (the email's home)
      // is deleted after the batch, so the §11.1 confirmation reads it up front.
      email: session.email,
      auditEntry: {
        // actorId MUST be null — the profile is deleted in this same batch.
        actorId: null,
        actorType,
        action: 'account.deleted',
        entityType: 'profile',
        entityId: userId,
        metadata: { source: 'account', initiated_by_self: true },
      },
      // The seat lapse rows carry a null actor too, for the same reason.
      actor: { id: null, type: actorType },
      source: 'account',
      leadStmts: (tx) => [selfErasureUnbannedGuard(tx, userId)],
      onBatchError: async (error) => {
        // Every `json()` sentinel fails the same way, so re-read the ban. A ban that
        // landed mid-request answers the guard's own 403. A failed re-read must not
        // hide the batch's error, and anything else goes on to the seat logic.
        let ban: { bannedAt: string | null; banReason: string | null } | undefined;
        try {
          [ban] = await db
            .select({ bannedAt: profiles.bannedAt, banReason: profiles.banReason })
            .from(profiles)
            .where(eq(profiles.id, userId));
        } catch {
          throw error;
        }
        if (ban?.bannedAt) {
          throw new ApiError(403, ApiErrorCode.FORBIDDEN, bannedAccountMessage(ban.banReason));
        }
      },
    });

    const body: DeleteAccountResponse = {
      message: 'Your account and personal data have been deleted.',
    };
    return json(body);
  };
}
