/**
 * `POST /api/admin/users/:id/erase` (AECI-2356) against the in-memory D1 harness.
 *
 * The load-bearing test is the parity one: the same fixture erased by
 * `DELETE /api/account` and by the operator route leaves the same rows behind, so
 * the operator path keeps exactly what self-deletion keeps and deletes exactly
 * what it deletes. The rest pins what only the operator path does: the admin as
 * actor, the request note, the closed ban, the refusals, the seam refusal and the
 * race guard.
 */

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  billingAccounts,
  claimThreadMessages,
  claimThreads,
  dmcaNotices,
  mailingList,
  products,
  profiles,
  requestConfirmations,
  reviews,
  stackGroups,
  stackItems,
  termsAcceptances,
  userActivityDaily,
  vendors,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { sendAccountDeletionEmail } from '../lib/email';
import type { AuthRecordLookup, FetchAuthRecords } from '../lib/supabase-admin';
import { submitCount } from '../posthog';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createDeleteAccountHandler } from './account';
import { BAN_ERASED_STATE, createAdminEraseUserHandler } from './admin-user-erasure';
import { runBatch } from '../db/batch';
import { batchSpy as spyOnBatches } from '../test/batch-spy';

vi.mock('../db/batch', async (importOriginal) =>
  (await import('../test/batch-spy')).spiedBatchModule(await importOriginal()),
);

vi.mock('../lib/email', () => ({
  sendAccountDeletionEmail: vi.fn(() => Promise.resolve('sent')),
}));

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TARGET = u(900);
const ADMIN = u(901);
const OTHER_ADMIN = u(902);
const EMAIL = 'me@example.com';
const NOTE = 'Emailed support 2026-12-03, ticket 4411';
const PROD_ENV: Env = { ...TEST_ENV, ENV: 'production' };

let t: TestDb;
beforeEach(async () => {
  vi.mocked(sendAccountDeletionEmail).mockClear();
  vi.mocked(submitCount).mockClear();
  t = await makeTestDb();
});
afterEach(() => t.dispose());

/** A GoTrue read that knows the target's address. */
const knows =
  (records: Record<string, string | null> = { [TARGET]: EMAIL }): FetchAuthRecords =>
  async (_env, ids) => {
    const map: AuthRecordLookup['records'] = new Map();
    for (const id of ids) {
      if (id in records) {
        map.set(id, {
          email: records[id] ?? null,
          last_sign_in_at: null,
          created_at: null,
          email_confirmed_at: null,
        });
      }
    }
    return { available: true, records: map, reason: 'ok' };
  };

const seamDown: FetchAuthRecords = async () => ({
  available: false,
  records: new Map(),
  reason: 'error',
});

function adminApp(handler: (c: never) => Promise<Response>, actor = ADMIN) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', {
      userId: actor,
      email: 'root@example.com',
      role: 'admin',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    await next();
  });
  a.post('/api/admin/users/:id/erase', handler as never);
  return a;
}

function erase(
  handler: (c: never) => Promise<Response>,
  opts: { id?: string; body?: unknown; env?: Env; actor?: string } = {},
): Promise<Response> {
  return Promise.resolve(
    adminApp(handler, opts.actor).request(
      `/api/admin/users/${opts.id ?? TARGET}/erase`,
      {
        method: 'POST',
        body: JSON.stringify(opts.body ?? { note: NOTE }),
        headers: { 'content-type': 'application/json' },
      },
      opts.env ?? TEST_ENV,
      fakeExecutionContext(),
    ),
  );
}

const okAuthDelete = () => vi.fn(async () => ({ ok: true }));

/** Seeds a banned reviewer the way `PATCH /api/admin/reviewers/:id` leaves one. */
async function seedBan(db: TestDb['db'], id = TARGET): Promise<string> {
  await db
    .update(profiles)
    .set({ bannedAt: '2026-11-30T00:00:00.000Z', banReason: 'Spam' })
    .where(eq(profiles.id, id));
  const workflowId = u(700);
  await db.insert(workflowInstances).values({
    id: workflowId,
    workflowType: 'reviewer_ban',
    entityId: id,
    currentState: 'banned',
  });
  return workflowId;
}

/**
 * Every kind of row self-deletion touches or keeps: a published review with a
 * firm, a Terms acceptance, a copyright notice, a message to another company, a
 * billing email, a pending confirmation, a found-via answer and an activity row.
 */
async function seedPerson(db: TestDb['db']): Promise<void> {
  await db.insert(profiles).values([
    { id: TARGET, displayName: 'Ada', role: 'reviewer' },
    { id: ADMIN, displayName: 'Root', role: 'admin' },
  ]);
  await db.insert(products).values({ id: u(1), slug: 'p', name: 'P', promotionStatus: 'promoted' });
  await db.insert(reviews).values({
    id: u(11),
    productId: u(1),
    reviewerId: TARGET,
    ratingOverall: 5,
    ratingOnboarding: 4,
    title: 'T',
    body: 'B',
    reviewerFirm: 'Acme Architects',
    status: 'approved',
  });
  await db.insert(termsAcceptances).values({
    id: 'terms-1',
    document: 'terms',
    version: '1.2',
    profileId: TARGET,
    email: EMAIL,
    acceptedAt: '2026-11-01T00:00:00.000Z',
    checkboxLabel: 'line',
    checkboxLabelSha256: 'hash',
    checkboxDefaultUnticked: false,
  });
  await db.insert(dmcaNotices).values({
    id: u(8),
    kind: 'notice',
    receivedAt: '2026-11-01T12:00:00.000Z',
    submitterName: 'Rights Holder',
    submitterContact: 'rights@example.test',
    contentIdentified: 'https://example.test/x',
    accountId: TARGET,
    action: 'removed',
    createdBy: ADMIN,
    updatedBy: ADMIN,
  });
  await db.insert(vendors).values([
    { id: u(2), slug: 'autodesk', companyName: 'Autodesk' },
    { id: u(3), slug: 'bentley', companyName: 'Bentley' },
  ]);
  await db.insert(claimThreads).values({ id: u(4), vendorAId: u(2), vendorBId: u(3) });
  await db.insert(claimThreadMessages).values({
    id: u(5),
    threadId: u(4),
    authorProfileId: TARGET,
    authorVendorId: u(2),
    body: 'Is this right?',
  });
  await db
    .insert(billingAccounts)
    .values({ id: u(40), vendorId: u(3), name: 'B', billingEmail: EMAIL });
  await db.insert(requestConfirmations).values({
    id: u(50),
    kind: 'claim',
    tokenHash: 'hash-50',
    submitterEmail: EMAIL,
    payload: '{}',
    termsVersion: '1.0',
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  await db.insert(mailingList).values({ email: EMAIL, foundVia: 'ai_tool', foundViaDetail: 'x' });
  await db.insert(userActivityDaily).values({
    userId: TARGET,
    day: '2026-11-01',
    role: 'reviewer',
    firstSeenAt: '2026-11-01T10:00:00.000Z',
    lastSeenAt: '2026-11-01T10:00:00.000Z',
  });
  // AECI-2216: a saved software list with a group, and the admin's own list, which
  // must survive (My stack §11.1).
  await db.insert(stackGroups).values([
    { id: u(70), profileId: TARGET, label: 'Field tools', position: 0 },
    { id: u(71), profileId: ADMIN, label: 'Mine', position: 0 },
  ]);
  await db.insert(stackItems).values([
    { id: u(72), profileId: TARGET, productId: u(1), groupId: u(70) },
    { id: u(73), profileId: TARGET, productId: u(1), groupId: null },
    { id: u(74), profileId: ADMIN, productId: u(1), groupId: u(71) },
  ]);
}

/**
 * AECI-2396: the two audit rows that hold the person's name, for the parity test only
 * (other tests assert an empty audit log after a refusal).
 */
async function seedNamedAudit(db: TestDb['db']): Promise<void> {
  await db.insert(auditLog).values([
    {
      id: u(60),
      actorId: TARGET,
      actorType: 'user',
      action: 'profile.updated',
      entityType: 'profile',
      entityId: TARGET,
      beforeState: { display_name: null },
      afterState: { display_name: 'Ada' },
      metadata: { source: 'account' },
    },
    {
      id: u(61),
      actorId: ADMIN,
      actorType: 'admin',
      action: 'vendor_claim.granted',
      entityType: 'vendor_request',
      entityId: u(62),
      afterState: { status: 'resolved', seat_display_name: 'Ada' },
      metadata: { seat_user_id: TARGET },
    },
  ]);
}

/** The rows an erasure leaves, with the per-run timestamps reduced to presence. */
async function snapshot(db: TestDb['db']) {
  return {
    profiles: (await db.select({ id: profiles.id }).from(profiles)).map((r) => r.id).sort(),
    reviews: (await db.select().from(reviews)).map((r) => ({
      id: r.id,
      reviewerId: r.reviewerId,
      reviewerFirm: r.reviewerFirm,
      status: r.status,
      anonymized: r.anonymizedAt !== null,
    })),
    terms: (await db.select().from(termsAcceptances)).map((r) => [r.id, r.profileId, r.email]),
    dmca: (await db.select().from(dmcaNotices)).map((r) => [r.id, r.accountId, r.action]),
    messages: (await db.select().from(claimThreadMessages)).map((r) => [
      r.id,
      r.authorProfileId,
      r.authorVendorId,
      r.body,
    ]),
    billing: (await db.select().from(billingAccounts)).map((r) => [r.id, r.billingEmail]),
    confirmations: (await db.select().from(requestConfirmations)).map((r) => r.id),
    mailing: (await db.select().from(mailingList)).map((r) => [r.foundVia, r.foundViaDetail]),
    activity: (await db.select().from(userActivityDaily)).map((r) => r.userId),
    stackGroups: (await db.select().from(stackGroups)).map((r) => r.profileId),
    stackItems: (await db.select().from(stackItems)).map((r) => r.profileId),
    // AECI-2396: the named rows stay, with the name cleared.
    auditNames: (await db.select().from(auditLog))
      .filter((r) => r.id === u(60) || r.id === u(61))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((r) => [r.id, r.beforeState, r.afterState]),
  };
}

describe('POST /api/admin/users/:id/erase', () => {
  it('leaves exactly the rows self-deletion leaves (parity with DELETE /api/account)', async () => {
    // Self-deletion on one database.
    await seedPerson(t.db);
    await seedNamedAudit(t.db);
    const self = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    self.onError(errorHandler());
    self.use('*', async (c, next) => {
      c.set('auth', {
        userId: TARGET,
        email: EMAIL,
        role: 'reviewer',
        vendorId: null,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    });
    self.delete('/api/account', createDeleteAccountHandler(t.factory, okAuthDelete()) as never);
    const selfRes = await self.request(
      '/api/account',
      { method: 'DELETE' },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(selfRes.status).toBe(200);
    const afterSelf = await snapshot(t.db);

    // The operator erasure on a second, identical database, the person banned.
    const t2 = await makeTestDb();
    try {
      await seedPerson(t2.db);
      await seedNamedAudit(t2.db);
      await seedBan(t2.db);
      const res = await erase(createAdminEraseUserHandler(t2.factory, knows(), okAuthDelete()));
      expect(res.status).toBe(200);
      expect(await snapshot(t2.db)).toEqual(afterSelf);
    } finally {
      t2.dispose();
    }

    // And the snapshot is what the Privacy Policy says survives.
    expect(afterSelf).toEqual({
      profiles: [ADMIN],
      reviews: [
        {
          id: u(11),
          reviewerId: null,
          reviewerFirm: null,
          status: 'approved',
          anonymized: true,
        },
      ],
      terms: [['terms-1', TARGET, EMAIL]],
      dmca: [[u(8), null, 'removed']],
      messages: [[u(5), null, u(2), 'Is this right?']],
      billing: [[u(40), null]],
      confirmations: [],
      mailing: [['ai_tool', null]],
      activity: [],
      stackGroups: [ADMIN],
      stackItems: [ADMIN],
      auditNames: [
        [u(60), { display_name: null }, { display_name: null }],
        [u(61), null, { status: 'resolved', seat_display_name: null }],
      ],
    });
  });

  it('writes account.deleted with the admin as actor, operator_run and the note', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ erased: true, auth_delete: 'skipped_non_production' });

    const rows = (await t.db.select().from(auditLog)).filter((a) => a.action === 'account.deleted');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: ADMIN,
      actorType: 'admin',
      entityType: 'profile',
      entityId: TARGET,
      metadata: {
        source: 'admin',
        initiated_by_self: false,
        operator_run: true,
        request_note: NOTE,
      },
    });
    // The confirmation goes to the address GoTrue holds, as self-deletion sends it.
    expect(sendAccountDeletionEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ to: EMAIL }),
    );
  });

  it('closes the reviewer_ban workflow as erased in the same batch', async () => {
    await seedPerson(t.db);
    const workflowId = await seedBan(t.db);
    const batch = spyOnBatches(runBatch);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()));
    expect(res.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    batch.mockRestore();

    const [wf] = await t.db.select().from(workflowInstances);
    expect(wf).toMatchObject({
      id: workflowId,
      currentState: BAN_ERASED_STATE,
      finalOutcome: 'completed',
    });
    expect(wf!.completedAt).not.toBeNull();
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions).toEqual([
      expect.objectContaining({
        workflowId,
        fromState: 'banned',
        toState: BAN_ERASED_STATE,
        actorId: ADMIN,
      }),
    ]);
  });

  it('erases a ban that has no workflow row, writing no transition', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    await t.db.delete(workflowInstances);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()));
    expect(res.status).toBe(200);
    expect(await t.db.select().from(workflowTransitions)).toEqual([]);
  });

  it('deletes the auth user on production only, as self-deletion does', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const deleteAuthUser = okAuthDelete();
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), deleteAuthUser), {
      env: PROD_ENV,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ erased: true, auth_delete: 'deleted' });
    expect(deleteAuthUser).toHaveBeenCalledWith(expect.anything(), TARGET);
  });

  it('never calls GoTrue delete off production', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const deleteAuthUser = okAuthDelete();
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), deleteAuthUser));
    expect(res.status).toBe(200);
    expect(deleteAuthUser).not.toHaveBeenCalled();
  });

  it('refuses an account that is not banned, writing nothing (422)', async () => {
    await seedPerson(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()));
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_STATE_TRANSITION',
    );
    expect((await snapshot(t.db)).profiles).toEqual([TARGET, ADMIN].sort());
    expect(await t.db.select().from(auditLog)).toEqual([]);
  });

  it("refuses the acting admin's own account (403)", async () => {
    await seedPerson(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()), {
      id: ADMIN,
    });
    expect(res.status).toBe(403);
    expect((await snapshot(t.db)).profiles).toContain(ADMIN);
  });

  it("refuses another admin's account, even if banned (403)", async () => {
    await seedPerson(t.db);
    await t.db
      .insert(profiles)
      .values({ id: OTHER_ADMIN, role: 'admin', bannedAt: '2026-11-30T00:00:00.000Z' });
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()), {
      id: OTHER_ADMIN,
    });
    expect(res.status).toBe(403);
    expect((await snapshot(t.db)).profiles).toContain(OTHER_ADMIN);
  });

  it('answers 404 for an unknown account', async () => {
    await seedPerson(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()), {
      id: u(999),
    });
    expect(res.status).toBe(404);
  });

  it('refuses with 503 and writes nothing when the address cannot be read', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const before = await snapshot(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, seamDown, okAuthDelete()));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'DEPENDENCY_FAILURE',
    );
    expect(await snapshot(t.db)).toEqual(before);
    expect(await t.db.select().from(auditLog)).toEqual([]);
  });

  it.each([
    ['has no sign-in record', {}],
    ['has a sign-in record with no email', { [TARGET]: null }],
  ])(
    'refuses an account that %s, writing nothing (422)',
    async (_label, records: Record<string, string | null>) => {
      await seedPerson(t.db);
      await seedBan(t.db);
      const before = await snapshot(t.db);
      const res = await erase(
        createAdminEraseUserHandler(t.factory, knows(records), okAuthDelete()),
      );
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'ERASURE_ADDRESS_UNKNOWN',
      );
      // The address-matched rows and the profile a retry needs are all still there.
      expect(await snapshot(t.db)).toEqual(before);
      expect(await t.db.select().from(auditLog)).toEqual([]);
    },
  );

  it('with no sign-in record, erases with an entered address the account signed in with', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows({}), okAuthDelete()), {
      body: { note: NOTE, email: '  Me@Example.com ' },
    });
    expect(res.status).toBe(200);
    const after = await snapshot(t.db);
    expect(after.profiles).toEqual([ADMIN]);
    // The address-matched rows went, as on the ordinary path.
    expect(after.billing).toEqual([[u(40), null]]);
    expect(after.confirmations).toEqual([]);
    const [row] = (await t.db.select().from(auditLog)).filter(
      (a) => a.action === 'account.deleted',
    );
    expect(row!.metadata).toMatchObject({ operator_run: true, address_source: 'operator' });
    // The audit row names where the address came from, never the address.
    expect(JSON.stringify(row)).not.toContain(EMAIL);
  });

  it('refuses an entered address the account never signed in with (422)', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const before = await snapshot(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows({}), okAuthDelete()), {
      body: { note: NOTE, email: 'someone-else@example.com' },
    });
    expect(res.status).toBe(422);
    expect(await snapshot(t.db)).toEqual(before);
  });

  it("ignores an entered address when GoTrue has one: the sign-in record's address wins", async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()), {
      body: { note: NOTE, email: 'someone-else@example.com' },
    });
    expect(res.status).toBe(200);
    expect((await snapshot(t.db)).billing).toEqual([[u(40), null]]);
    const [row] = (await t.db.select().from(auditLog)).filter(
      (a) => a.action === 'account.deleted',
    );
    expect(row!.metadata).toMatchObject({ address_source: 'auth' });
  });

  it('fences sign-in: the erased id cannot get a profile back (AECI-2356)', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()));
    expect(res.status).toBe(200);
    // The auth id survives off production. The callback's ensure must not revive it.
    const { ensureProfileRow } = await import('../lib/profile-provisioning');
    await expect(ensureProfileRow(t.db, TARGET, 'auth-callback')).rejects.toMatchObject({
      status: 403,
    });
    expect((await snapshot(t.db)).profiles).toEqual([ADMIN]);
  });

  it('rolls back everything when the ban is lifted between the read and the batch (422)', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    // The GoTrue read runs between the target read and the batch: reinstate there.
    const racing: FetchAuthRecords = async (env, ids) => {
      await t.db.update(profiles).set({ bannedAt: null, banReason: null });
      return knows()(env, ids);
    };
    const res = await erase(createAdminEraseUserHandler(t.factory, racing, okAuthDelete()));
    expect(res.status).toBe(422);
    const after = await snapshot(t.db);
    expect(after.profiles).toEqual([TARGET, ADMIN].sort());
    expect(after.reviews[0]!.reviewerId).toBe(TARGET);
    expect(await t.db.select().from(auditLog)).toEqual([]);
  });

  it('answers 404 to a second erasure that loses the race', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const racing: FetchAuthRecords = async (env, ids) => {
      await t.db.delete(userActivityDaily);
      await t.db.update(reviews).set({ reviewerId: null, anonymizedAt: '2026-12-03T00:00:00Z' });
      await t.db.delete(termsAcceptances);
      await t.db.update(dmcaNotices).set({ accountId: null });
      await t.db.update(claimThreadMessages).set({ authorProfileId: null });
      await t.db.delete(profiles).where(eq(profiles.id, TARGET));
      return knows()(env, ids);
    };
    const res = await erase(createAdminEraseUserHandler(t.factory, racing, okAuthDelete()));
    expect(res.status).toBe(404);
    expect(await t.db.select().from(auditLog)).toEqual([]);
  });

  it('refuses a note with an email address in it (400)', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()), {
      body: { note: `From ${EMAIL} on 2026-12-03` },
    });
    expect(res.status).toBe(400);
    expect((await snapshot(t.db)).profiles).toContain(TARGET);
  });

  // The cross-site text/plain refusal moved to the admin router (AECI-2361):
  // `admin-write-origin.registration.spec.ts`.

  it('refuses a blank note (400)', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()), {
      body: { note: '   ' },
    });
    expect(res.status).toBe(400);
  });

  it('erases a banned vendor seat beside an unbanned one and leaves the vendor alone', async () => {
    await seedPerson(t.db);
    await t.db
      .update(profiles)
      .set({ role: 'vendor_admin', vendorId: u(2) })
      .where(eq(profiles.id, TARGET));
    await t.db.insert(profiles).values({ id: u(903), role: 'vendor_admin', vendorId: u(2) });
    await seedBan(t.db);
    const [before] = await t.db
      .select()
      .from(vendors)
      .where(eq(vendors.id, u(2)));
    const res = await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()));
    expect(res.status).toBe(200);
    const [after] = await t.db
      .select()
      .from(vendors)
      .where(eq(vendors.id, u(2)));
    expect(after).toEqual(before);
    expect((await snapshot(t.db)).profiles).toEqual([ADMIN, u(903)].sort());
  });

  it('counts each outcome on aeci.admin.account_erasure', async () => {
    await seedPerson(t.db);
    await seedBan(t.db);
    await erase(createAdminEraseUserHandler(t.factory, knows(), okAuthDelete()));
    expect(submitCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'aeci.admin.account_erasure',
      1,
      ['outcome:ok'],
    );
  });
});
