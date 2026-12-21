/**
 * Admin user surface (AECI-692 / `docs/ADMIN_PANEL_SPEC.md` §5.8) — Drizzle/D1,
 * behind `requireAdmin()`.
 *
 *   GET /api/admin/users      — paginated list, filters + name/email search
 *   GET /api/admin/users/:id  — profile, auth account, seat, invites, counts
 *   GET /api/admin/users/:id/audit — the person's audit trail (AECI-693)
 *
 * Until this shipped there was no user list at all. `GET /api/admin/reviewers`
 * selects `WHERE banned_at IS NOT NULL`, so the only person-shaped surface in the
 * console showed *only banned people*; everyone else appeared incidentally as a
 * review's author, a claim's submitter, or a seat row on a claim card. An
 * operator could not look up an arbitrary account at all — which is also why ban
 * had no home: it could only be *initiated* from the review queue's
 * repeat-offender prompt and *reversed* on `/admin/reviewers`.
 *
 * ── THREE READS, AND NO NEW `banned_at` WRITER ───────────────────────────────
 * Ban and reinstate reuse `PATCH /api/admin/reviewers/:id`
 * (`routes/admin-reviewers.ts`) completely unchanged — same guardrails (cannot
 * ban an admin or yourself, 422 on a repeat), same role-aware audit actions
 * (`reviewer.banned` / `vendor_admin.banned` / `.unbanned`), same
 * `workflow_instances` toggle, all in one `db.batch`. That handler is the SOLE
 * writer of `profiles.banned_at` anywhere in the codebase and this module adds
 * no second one; `banned-at-writers.spec.ts` asserts it at the source level.
 *
 * Seat revoke is likewise not here. It stays `DELETE /api/admin/vendors/:id/
 * seats/:userId`, because a revoke decision needs the roster's blast radius (the
 * other seats, the entitlement state) that a person-scoped page cannot show, and
 * because the revoke-≠-ban-≠-entitlement-clear copy invariants
 * (`AUTH_AND_RLS.md` §3.2) must live in exactly one place. `seat.vendor_id` is
 * shipped so the UI can link straight there.
 *
 * All three GETs emit **no `audit_log` row** — reads write nothing
 * (`ADMIN_PANEL_SPEC.md` §9.3; ADR 0022 scopes the §26.1 invariant). `json()`
 * sets `private, no-store` and `/admin/*` is absent from `ROUTE_CACHE_PATTERNS`.
 *
 * ── THE SEAM IS ABSENT MORE OFTEN THAN IT IS PRESENT ─────────────────────────
 * `SUPABASE_SERVICE_ROLE_KEY` is legitimately unset on local dev and in the CI
 * e2e stack, so the degraded path is the DEFAULT path there, not an edge case. Every auth-derived field is therefore
 * tri-state: `auth_available` says whether the seam ran, an absent record says
 * the account does not exist, and a `null` field says the account has no such
 * value. Collapsing any two of those is how "Account status unknown" hid a
 * misconfigured key for a day on 2026-08-24.
 */

import {
  ADMIN_USER_SORT_DEFAULT_ORDER,
  AdminUserAuditQuerySchema,
  AdminUserAuditResponseSchema,
  AdminUserDetailSchema,
  AdminUsersListQuerySchema,
  AdminUsersSearchBodySchema,
  AdminUsersListResponseSchema,
  ApiErrorCode,
  REPEAT_OFFENDER_THRESHOLD,
  storedFoundVia,
  type AdminUserAuditScope,
  type AdminUserAuthAccount,
  type AdminUserCounts,
  type AdminUserDetail,
  type AdminUserEmailSearch,
  type AdminUserPendingInvite,
  type AdminUserRow,
  type AdminUserSeat,
  type AdminUsersListQuery,
  type AdminUsersListResponse,
  type SortOrder,
} from '@aeci/shared';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import {
  auditLog,
  licenses,
  profileAudiences,
  profileDetails,
  profiles,
  reviews,
  taxonomyAudiences,
  vendorRequests,
  vendorSeatInvites,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { readAdminAuditPage, type FetchAuthEmails } from '../lib/admin-audit-page';
import type { AuthzVariables } from '../lib/authz';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import { textAsc } from '../lib/collation';
import { resolveAdminUserOrderBy } from '../lib/sort';
import { likeContains } from '../lib/sql-like';
import {
  fetchAuthUserEmailsResult,
  fetchAuthUserRecords,
  findAuthUserByEmail,
  listAllAuthUserRecords,
  type AuthRecordLookup,
  type AuthUserRecord,
  type FetchAuthRecords,
  type FindAuthUserByEmail,
  type ListAllAuthRecords,
} from '../lib/supabase-admin';
import { VENDOR_ADMIN_ROLE } from '../lib/claimed-vendors';
import { pendingModerationCountStatements } from '../lib/ban-reject-pending';
import { accountCountStatements } from '../lib/dmca-notices';
import { runBatch } from '../db/batch';
import { jsonExtract } from '../db/dialect';

type AdminUserContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function requiredParam(c: AdminUserContext, name: string): string {
  const value = c.req.param(name);
  if (!value) {
    throw new ApiError(400, ApiErrorCode.VALIDATION_FAILED, `Missing ${name}`, { field: name });
  }
  return value;
}

function parseQuery<T>(c: AdminUserContext, schema: { parse: (input: unknown) => T }): T {
  return schema.parse(Object.fromEntries(new URL(c.req.url).searchParams));
}

/**
 * The list's query: from the URL on `GET /api/admin/users`, from the JSON body
 * on `POST /api/admin/users/search` (AECI-2423). A search term can be an email
 * address, and both Workers log request URLs, so the GET refuses one rather than
 * quietly running it.
 */
async function readListQuery(c: AdminUserContext): Promise<AdminUsersListQuery> {
  if (c.req.method === 'POST') {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Body must be JSON');
    }
    return AdminUsersSearchBodySchema.parse(raw);
  }
  if (new URL(c.req.url).searchParams.has('search')) {
    throw new ApiError(
      400,
      ApiErrorCode.VALIDATION_FAILED,
      'Send a search in the body of POST /api/admin/users/search, never in the URL',
      { field: 'search' },
    );
  }
  return parseQuery(c, AdminUsersListQuerySchema);
}

/**
 * A seat is `role = 'vendor_admin' AND vendor_id IS NOT NULL` — the same shape
 * `seatsOf()` (`routes/vendor-shared.ts`) uses per-vendor, expressed here
 * unbound so the list can filter on "holds any seat".
 *
 * Both halves matter. A `reviewer` row carrying a stale `vendor_id` is NOT a
 * seat and must not be counted as one, or `/admin/users?has_seat=true` would
 * disagree with `GET /api/vendor/seats` about who has access — and those two
 * disagreeing is a support ticket that starts "the portal says I'm not on the
 * account".
 */
function holdsSeat(): SQL {
  return and(eq(profiles.role, VENDOR_ADMIN_ROLE), isNotNull(profiles.vendorId)) as SQL;
}

/** The exact complement of {@link holdsSeat}. Written as an explicit `or` rather
 *  than `not(and(...))` because SQLite's three-valued logic makes `NOT` over a
 *  nullable column surprising: `NOT (role='vendor_admin' AND vendor_id IS NOT
 *  NULL)` is what we want here, but the `IS NULL` form says it without relying
 *  on the reader to work that through. */
function holdsNoSeat(): SQL {
  return or(ne(profiles.role, VENDOR_ADMIN_ROLE), isNull(profiles.vendorId)) as SQL;
}

/** Map a GoTrue record onto the wire block. `null` in, `null` out — the caller's
 *  `auth_available` is what says whether that means "seam down" or "no account". */
function toAuthAccount(record: AuthUserRecord | undefined): AdminUserAuthAccount | null {
  if (!record) return null;
  return {
    email: record.email,
    last_sign_in_at: record.last_sign_in_at,
    created_at: record.created_at,
    email_confirmed_at: record.email_confirmed_at,
  };
}

/** Build the seat block from a `profiles` row joined to its vendor. Returns
 *  `null` unless BOTH the role and the join hold — see {@link holdsSeat}. */
function toSeat(row: {
  role: string;
  vendorId: string | null;
  seatOwner: boolean;
  vendorCompanyName: string | null;
  vendorSlug: string | null;
}): AdminUserSeat | null {
  if (row.role !== VENDOR_ADMIN_ROLE) return null;
  if (!row.vendorId || !row.vendorCompanyName || !row.vendorSlug) return null;
  return {
    vendor_id: row.vendorId,
    company_name: row.vendorCompanyName,
    slug: row.vendorSlug,
    owner: row.seatOwner,
  };
}

// ─── GET /api/admin/users ────────────────────────────────────────────────────

/**
 * Profile ids, most recent sign-in first or last per `order`.
 *
 * An id with no sign-in sorts LAST in both directions, whether the account has never
 * signed in or has no `auth.users` row, the same way an unnamed account does on
 * `sort=name`. Timestamps compare as instants because GoTrue's fractional digits vary.
 * `id ASC` is the tiebreaker on every other list, and it is here too.
 */
function rankByLastSignIn(
  ids: readonly string[],
  records: AuthRecordLookup['records'],
  order: SortOrder,
): string[] {
  const signedInAt = new Map<string, number>();
  for (const id of ids) {
    const at = Date.parse(records.get(id)?.last_sign_in_at ?? '');
    if (!Number.isNaN(at)) signedInAt.set(id, at);
  }
  return [...ids].sort((a, b) => {
    const left = signedInAt.get(a);
    const right = signedInAt.get(b);
    if (left !== right) {
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return order === 'asc' ? left - right : right - left;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * The user list — **profiles-first**, and that is a decision not a convenience.
 *
 * GoTrue's own `GET /admin/users` would literally answer "every account with an
 * auth row", but ONE Supabase project backs EVERY environment (ADR 0017), so an
 * auth-first list rendered on production would include staging and preview
 * signups, and its "has no profile" rows would be ambiguous across tiers.
 * `profiles` is the per-environment truth; the seam enriches the page that D1
 * already chose.
 *
 * The `count()` statement carries no join because every filter is on `profiles`.
 * If a filter on the vendor ever lands here it has to be added to BOTH — the two
 * predicates must stay identical or `total` stops describing `data`.
 *
 * `sort=last_sign_in` is the one path where the seam runs before the page is chosen.
 * It sweeps every account, ranks the filtered ids, then reads only the page's rows, and
 * the sweep's records fill the `auth` blocks so there is no fan-out after it. A failed
 * sweep orders by `created` instead and reports `auth_available: false`, which the
 * screen reads as "this sort did not run".
 */
export function createAdminUsersListHandler(
  dbFor: DbFactory = getDb,
  fetchRecords: FetchAuthRecords = fetchAuthUserRecords,
  findByEmail: FindAuthUserByEmail = findAuthUserByEmail,
  listAllRecords: ListAllAuthRecords = listAllAuthUserRecords,
): (c: AdminUserContext) => Promise<Response> {
  return async (c) => {
    const query = await readListQuery(c);
    const { db } = dbFor(c.env);

    const search = query.search?.trim();

    // The email leg runs BEFORE D1, because its result is a `WHERE` disjunct.
    //
    // Gated on `@` so typing a name costs no round trip. It is an EXACT match:
    // GoTrue's `?filter=` is a case-sensitive substring over email OR display
    // name, and `findAuthUserByEmail` narrows it to an exact lowercased equality
    // client-side (without which `jane@acme.com` matches `jane@acme.com.evil.io`).
    // So a partial like `@acme.com` legitimately finds nothing, and the response
    // says which of the three things happened rather than leaving an empty page
    // to be read as "no such user".
    let emailSearch: AdminUserEmailSearch | null = null;
    let emailMatchId: string | null = null;
    if (search && search.includes('@')) {
      const found = await findByEmail(c.env, search);
      if (found.skipped || !found.ok) {
        emailSearch = 'unavailable';
      } else if (found.user) {
        emailSearch = 'matched';
        emailMatchId = found.user.id;
      } else {
        emailSearch = 'no_match';
      }
    }

    const where = and(
      search
        ? or(
            likeContains(profiles.displayName, search),
            emailMatchId ? eq(profiles.id, emailMatchId) : undefined,
          )
        : undefined,
      query.role === undefined ? undefined : eq(profiles.role, query.role),
      query.banned === undefined
        ? undefined
        : query.banned
          ? isNotNull(profiles.bannedAt)
          : isNull(profiles.bannedAt),
      query.has_seat === undefined ? undefined : query.has_seat ? holdsSeat() : holdsNoSeat(),
    );

    const selectRows = () =>
      db
        .select({
          id: profiles.id,
          displayName: profiles.displayName,
          role: profiles.role,
          vendorId: profiles.vendorId,
          seatOwner: profiles.seatOwner,
          bannedAt: profiles.bannedAt,
          createdAt: profiles.createdAt,
          updatedAt: profiles.updatedAt,
          vendorCompanyName: vendors.companyName,
          vendorSlug: vendors.slug,
          companyType: profileDetails.companyType,
          companySize: profileDetails.companySize,
        })
        .from(profiles)
        // Cannot multiply rows: `profiles.vendor_id` is single-valued, so this is
        // at most one vendor per profile (`AUTH_AND_RLS.md` §3.2 exclusivity).
        .leftJoin(vendors, eq(vendors.id, profiles.vendorId))
        // Cannot multiply rows either: `profile_details` is keyed by `profile_id`
        // (AECI-1296). No filter reads it, so `count()` below needs no join.
        .leftJoin(profileDetails, eq(profileDetails.profileId, profiles.id));

    const offset = (query.page - 1) * query.perPage;
    const sweep = query.sort === 'last_sign_in' ? await listAllRecords(c.env) : null;

    let rows: Awaited<ReturnType<typeof selectRows>>;
    let total: number;
    if (sweep?.available) {
      const candidates = await db.select({ id: profiles.id }).from(profiles).where(where);
      const ranked = rankByLastSignIn(
        candidates.map((row) => row.id),
        sweep.records,
        query.order ?? ADMIN_USER_SORT_DEFAULT_ORDER.last_sign_in,
      );
      const pageIds = ranked.slice(offset, offset + query.perPage);
      // `inArray` is bound to `perPage`, which caps at 50, under D1's 100 parameters.
      const found = pageIds.length ? await selectRows().where(inArray(profiles.id, pageIds)) : [];
      const byId = new Map(found.map((row) => [row.id, row]));
      rows = pageIds.flatMap((id) => byId.get(id) ?? []);
      total = ranked.length;
    } else {
      const [pageRows, totals] = await runBatch(db, [
        selectRows()
          .where(where)
          .orderBy(...resolveAdminUserOrderBy(query.sort, query.order))
          .limit(query.perPage)
          .offset(offset),
        db.select({ value: count() }).from(profiles).where(where),
      ]);
      rows = pageRows;
      total = totals[0]?.value ?? 0;
    }

    // One bounded fan-out AFTER the page is chosen — `perPage` GETs in waves of
    // WORKER_CONNECTION_LIMIT, which is why `perPage` caps at 50 here. A sweep already
    // holds these records, and a failed one must not cost a second failure.
    const lookup =
      sweep ??
      (await fetchRecords(
        c.env,
        rows.map((row) => row.id),
      ));

    const body: AdminUsersListResponse = {
      data: rows.map(
        (row): AdminUserRow => ({
          id: row.id,
          display_name: row.displayName,
          role: row.role,
          seat: toSeat(row),
          auth: toAuthAccount(lookup.records.get(row.id)),
          banned_at: row.bannedAt,
          created_at: row.createdAt,
          updated_at: row.updatedAt,
          company_type: row.companyType,
          company_size: row.companySize,
        }),
      ),
      page: query.page,
      perPage: query.perPage,
      total,
      auth_available: lookup.available,
      email_search: emailSearch,
    };

    validateResponseInDev(c.env, () => {
      AdminUsersListResponseSchema.parse(body);
    });
    return json(body);
  };
}

// ─── GET /api/admin/users/:id ────────────────────────────────────────────────

const EMPTY_REVIEW_COUNTS: AdminUserCounts['reviews'] = {
  pending: 0,
  approved: 0,
  rejected: 0,
  archived: 0,
  removed: 0,
};

/**
 * One person, everything the console knows about them.
 *
 * Three round trips by construction, and the order is forced: D1 first (the
 * profile, its seat, and the counts that need no address), then the seam (to
 * learn the address), then the two reads that are *keyed by* that address.
 * Pending invites and request matches are addressed to an email, not to a user
 * id — `vendor_seat_invites.email` deliberately has no `profiles` FK (an invitee
 * usually has no account yet) and `vendor_requests` has no submitter FK at all
 * (submission is anonymous) — so with the seam down they are genuinely
 * unknowable, and both report `null` rather than an empty answer.
 *
 * **There are no page-view stats here and there never will be.** AECI-585
 * dropped `page_views.user_id` / `session_id` / `profile_role`, and
 * `ADMIN_PANEL_SPEC.md` §9 item 7 forbids visitor↔account correlation. There is
 * no join column to reconstruct, by decision.
 */
export function createAdminUserDetailHandler(
  dbFor: DbFactory = getDb,
  fetchRecords: FetchAuthRecords = fetchAuthUserRecords,
): (c: AdminUserContext) => Promise<Response> {
  return async (c) => {
    const userId = requiredParam(c, 'id');
    const { db } = dbFor(c.env);

    const [
      profileRows,
      reviewRows,
      invitesSent,
      licensesGranted,
      audienceRows,
      dmcaTakedowns,
      dmcaCounterNotices,
      pendingUpdates,
      pendingResponses,
    ] = await runBatch(db, [
      db
        .select({
          id: profiles.id,
          displayName: profiles.displayName,
          role: profiles.role,
          vendorId: profiles.vendorId,
          trustTier: profiles.trustTier,
          workEmailVerified: profiles.workEmailVerified,
          seatOwner: profiles.seatOwner,
          bannedAt: profiles.bannedAt,
          banReason: profiles.banReason,
          createdAt: profiles.createdAt,
          updatedAt: profiles.updatedAt,
          vendorCompanyName: vendors.companyName,
          vendorSlug: vendors.slug,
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
        .leftJoin(vendors, eq(vendors.id, profiles.vendorId))
        // AECI-1296: the "About you" answers, at most one row per profile.
        .leftJoin(profileDetails, eq(profileDetails.profileId, profiles.id))
        .where(eq(profiles.id, userId)),
      // Grouped, not four scalar counts: one statement, and a status the CHECK
      // gains later shows up as an unmapped key rather than silently vanishing.
      db
        .select({ status: reviews.status, value: count() })
        .from(reviews)
        .where(eq(reviews.reviewerId, userId))
        .groupBy(reviews.status),
      // All time, any state — a spent or revoked invite still happened.
      db
        .select({ value: count() })
        .from(vendorSeatInvites)
        .where(eq(vendorSeatInvites.invitedById, userId)),
      // Licenses this account granted, any state (AECI-1358).
      db.select({ value: count() }).from(licenses).where(eq(licenses.grantedBy, userId)),
      // The audiences the person picked, A to Z with the `id` tiebreaker (AECI-1243).
      db
        .select({
          id: taxonomyAudiences.id,
          name: taxonomyAudiences.name,
          slug: taxonomyAudiences.slug,
        })
        .from(profileAudiences)
        .innerJoin(taxonomyAudiences, eq(taxonomyAudiences.id, profileAudiences.audienceId))
        .where(eq(profileAudiences.profileId, userId))
        .orderBy(textAsc(taxonomyAudiences.name), asc(taxonomyAudiences.id)),
      // AECI-1665: the copyright counts, from the predicates `/admin/dmca?account=` uses.
      ...accountCountStatements(db, userId),
      // AECI-1949: what a ban's `reject_pending` would reject besides the pending
      // reviews, from the predicates the ban itself uses.
      ...pendingModerationCountStatements(db, userId),
    ]);

    const profile = profileRows[0];
    // 404 before anything else is rendered: an unknown id must not come back as
    // a successful page of zeroes.
    if (!profile) throw notFoundError('profile', { id: userId });

    const reviewCounts = { ...EMPTY_REVIEW_COUNTS };
    for (const row of reviewRows) {
      if (row.status in reviewCounts) {
        reviewCounts[row.status as keyof typeof reviewCounts] = row.value;
      }
    }

    const lookup = await fetchRecords(c.env, [userId]);
    const record = lookup.records.get(userId);
    const email = record?.email ?? null;

    // Keyed by address, so they are unknowable without the seam. `null`, never
    // `[]` or `0` — an empty answer here would assert "no invites / no requests",
    // which is a different and possibly false claim.
    let pendingInvites: AdminUserPendingInvite[] | null = null;
    let requestsByEmail: number | null = null;
    if (email) {
      const nowIso = new Date().toISOString();
      const [inviteRows, requestCounts] = await runBatch(db, [
        db
          .select({
            id: vendorSeatInvites.id,
            email: vendorSeatInvites.email,
            expiresAt: vendorSeatInvites.expiresAt,
            createdAt: vendorSeatInvites.createdAt,
            invitedByName: profiles.displayName,
            vendorId: vendorSeatInvites.vendorId,
            vendorName: vendors.companyName,
          })
          .from(vendorSeatInvites)
          .leftJoin(profiles, eq(profiles.id, vendorSeatInvites.invitedById))
          .innerJoin(vendors, eq(vendors.id, vendorSeatInvites.vendorId))
          .where(
            and(
              // Invite addresses ARE normalized on write (`normalizeInviteEmail`),
              // and GoTrue stores lowercased, so a direct `eq` is exact here.
              eq(vendorSeatInvites.email, email.toLowerCase()),
              isNull(vendorSeatInvites.acceptedAt),
              isNull(vendorSeatInvites.revokedAt),
              // "Pending" is both terminal columns null; "LIVE" additionally
              // requires an unexpired row, and the caller applies that — the
              // shared `pendingInvitesFor` predicate deliberately does not.
              gt(vendorSeatInvites.expiresAt, nowIso),
            ),
          )
          // Newest invite first, `id` breaking a same-millisecond tie
          // (AECI-1243). The page re-sorts on a header click.
          .orderBy(desc(vendorSeatInvites.createdAt), desc(vendorSeatInvites.id)),
        db
          .select({ value: count() })
          .from(vendorRequests)
          // `lower()` on BOTH sides: `submitter_email` is `.trim()`-ed but NOT
          // lowercased on write (`api/requests.ts`), so a bare `eq` against a
          // GoTrue address silently misses `Jane@Acme.com`.
          .where(sql`lower(${vendorRequests.submitterEmail}) = ${email.toLowerCase()}`),
      ]);

      pendingInvites = inviteRows.map(
        (row): AdminUserPendingInvite => ({
          id: row.id,
          email: row.email,
          invited_by: row.invitedByName,
          expires_at: row.expiresAt,
          created_at: row.createdAt,
          vendor_id: row.vendorId,
          vendor_name: row.vendorName,
        }),
      );
      requestsByEmail = requestCounts[0]?.value ?? 0;
    }

    const body: AdminUserDetail = {
      id: profile.id,
      display_name: profile.displayName,
      role: profile.role,
      trust_tier: profile.trustTier,
      work_email_verified: profile.workEmailVerified,
      seat_owner: profile.seatOwner,
      banned_at: profile.bannedAt,
      ban_reason: profile.banReason,
      created_at: profile.createdAt,
      updated_at: profile.updatedAt,
      auth: toAuthAccount(record),
      auth_available: lookup.available,
      seat: toSeat(profile),
      pending_invites: pendingInvites,
      counts: {
        reviews: reviewCounts,
        seat_invites_sent: invitesSent[0]?.value ?? 0,
        licenses_granted: licensesGranted[0]?.value ?? 0,
        requests_by_email: requestsByEmail,
        dmca_takedowns: dmcaTakedowns[0]?.value ?? 0,
        dmca_counter_notices: dmcaCounterNotices[0]?.value ?? 0,
        pending_moderation: {
          review_updates: pendingUpdates[0]?.value ?? 0,
          review_responses: pendingResponses[0]?.value ?? 0,
        },
      },
      // Server-computed from the same constant the moderation queue uses, so the
      // two surfaces cannot label the same person differently.
      repeat_offender: reviewCounts.rejected >= REPEAT_OFFENDER_THRESHOLD,
      about: {
        company_type: profile.companyType,
        company_size: profile.companySize,
        primary_role: profile.primaryRole,
        firm_name: profile.firmName,
        linkedin_url: profile.linkedinUrl,
        audiences: audienceRows,
        onboarding: profile.onboardingCompletedAt
          ? 'completed'
          : profile.onboardingSkippedAt
            ? 'skipped'
            : 'pending',
        // AECI-2208: the About you "How did you find us?" answer. An
        // off-vocabulary value (no CHECK) reads as `null`.
        found_via: storedFoundVia(profile.foundVia),
        found_via_detail: profile.foundViaDetail,
      },
    };

    validateResponseInDev(c.env, () => {
      AdminUserDetailSchema.parse(body);
    });
    return json(body);
  };
}

// ─── GET /api/admin/users/:id/audit (AECI-693) ───────────────────────────────

/**
 * The two actions that name a person only in `metadata.seat_user_id`. Both are
 * filed under another entity (`vendor_request` and `billing_account`), so the
 * profile entity leg cannot see them. A new action that names the person this
 * way must be added here, or it stays off the user trail.
 */
export const USER_METADATA_ACTIONS = [
  'vendor_claim.granted',
  'license.cancel_at_term_end_cleared',
] as const;

/**
 * The user trail's `where`, per scope. Three legs:
 *
 *  1. **Entity**: `entity_type = 'profile' AND entity_id = :id`, served by
 *     `audit_log_entity_idx`. It catches every profile writer: create, update,
 *     erasure, seat accept and provision, seat revoke, ban and unban, the
 *     seat-revoked `notification.sent`, and the `notification_preferences.*`
 *     writers.
 *  2. **Metadata**: {@link USER_METADATA_ACTIONS} with `$.seat_user_id = :id`,
 *     served by `audit_log_action_idx`. The JSON test runs only on rows with one
 *     of those two actions, so it scales with claim volume, not with `audit_log`.
 *  3. **Actor**: `actor_id = :id`, served by the partial `audit_log_actor_idx`.
 *
 * `entity` is legs 1 and 2, `actor` is leg 3, `all` is the three.
 *
 * **Every leg is a flat, top-level OR term (AECI-1484).** SQLite plans an OR of
 * indexable terms as a MULTI-INDEX OR: one index search per leg, then a rowid
 * union. That only works when each OR term is an AND of one indexable test plus
 * residual filters. A term like `AND(OR(...), OR(...))` fits no single index, so
 * the planner gives up and scans `audit_log`. So `all` is ONE
 * `or(entity, metadata, actor)`, and any filter added later goes inside each leg,
 * never around the OR. The EXPLAIN test in `admin-users.spec.ts` guards it.
 *
 * `agreement.linked` is left out on purpose. It names the person only in
 * `after_state.profile_id`, which no index reaches, and the claim trail already
 * shows it (`ADMIN_PANEL_SPEC.md` §5.8).
 */
export function userAuditWhere(userId: string, scope: AdminUserAuditScope): SQL | undefined {
  const entityLeg = and(eq(auditLog.entityType, 'profile'), eq(auditLog.entityId, userId));
  const metadataLeg = and(
    inArray(auditLog.action, [...USER_METADATA_ACTIONS]),
    sql`${jsonExtract(auditLog.metadata, '$.seat_user_id')} = ${userId}`,
  );
  const actorLeg = eq(auditLog.actorId, userId);

  switch (scope) {
    case 'entity':
      return or(entityLeg, metadataLeg);
    case 'actor':
      return actorLeg;
    default:
      return or(entityLeg, metadataLeg, actorLeg);
  }
}

/**
 * `GET /api/admin/users/:id/audit`: the person's audit trail on
 * `/admin/users/:id` (AECI-693, `ADMIN_PANEL_SPEC.md` §5.8).
 *
 * A one-row gate on `profiles.id` runs first, so an unknown id is 404, the same
 * answer the detail GET gives. Without it an unknown id would return an empty
 * page, which reads as "no history" rather than "no such person". An erased
 * account 404s too, because its profile row is gone.
 *
 * Paging, ordering, actor names and the email seam are `readAdminAuditPage`'s.
 * Read-only: no `audit_log` row (ADR 0022), no rate limit, no cache tag.
 */
export function createAdminUserAuditHandler(
  dbFor: DbFactory = getDb,
  fetchEmails: FetchAuthEmails = fetchAuthUserEmailsResult,
): (c: AdminUserContext) => Promise<Response> {
  return async (c) => {
    const userId = requiredParam(c, 'id');
    const query = parseQuery(c, AdminUserAuditQuerySchema);
    const { db } = dbFor(c.env);

    const [found] = await db
      .select({ id: profiles.id })
      .from(profiles)
      .where(eq(profiles.id, userId))
      .limit(1);
    if (!found) throw notFoundError('profile', { id: userId });

    const body = await readAdminAuditPage(
      db,
      c.env,
      userAuditWhere(userId, query.scope),
      query,
      fetchEmails,
    );

    validateResponseInDev(c.env, () => {
      AdminUserAuditResponseSchema.parse(body);
    });
    return json(body);
  };
}
