/**
 * Integration field contests, AECi side (AECI-1008). The Linear seam is injected,
 * so the post-commit `waitUntil` is asserted without a transport. The real
 * creator has its own spec (`lib/linear-contests.spec.ts`).
 */

import { AdminContestSchema, ListAdminContestsResponseSchema } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  claimThreadMessages,
  claimThreads,
  claims,
  fieldOverrides,
  integrationFieldChallenges,
  integrations,
  productVendors,
  products,
  profiles,
  taxonomyDataObjects,
  vendors,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import { requireAdmin, type AuthzVariables } from '../lib/authz';
import { makeTestJwks, type TestJwks } from '../test/auth';
import { readAdminQueueCounts } from '../lib/admin-queue-counts';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { racingFactory } from '../test/racing-factory';
import {
  createAdminContestsListHandler,
  createModerateContestHandler,
  planAcceptWrites,
} from './admin-contests';
import { createSubmitContestHandler } from './vendor-contests';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const VENDOR_A = uuid(1);
const VENDOR_B = uuid(2);
const P_SOURCE = uuid(10);
const P_TARGET = uuid(11);
const I_MAIN = uuid(20);
const SEAT_A = uuid(100);
/** The owner's seat. An owner with no active seat gets no owner-routed contest
 *  (AECI-989), so the owner routes below need one. */
const SEAT_B = uuid(101);
const ADMIN_ID = uuid(200);

const AUTH_A: AuthzVariables['auth'] = {
  userId: SEAT_A,
  email: 'a@example.test',
  role: 'vendor_admin',
  vendorId: VENDOR_A,
  entitlementTier: 'unclaimed',
  entitlement: null,
};
const ADMIN: AuthzVariables['auth'] = {
  userId: ADMIN_ID,
  email: 'admin@aeci.test',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
};

let t: TestDb;
let claimed = false;
/** The env `call` passes. The purge tests swap in a queue that records its sends. */
let callEnv: Env = TEST_ENV as Env;
const fileIssue = vi.fn();

beforeEach(async () => {
  claimed = false;
  fileIssue.mockReset().mockResolvedValue({ status: 'created', issueId: 'x', issueUrl: 'y' });
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR_A, slug: 'autodesk', companyName: 'Autodesk' },
    { id: VENDOR_B, slug: 'bentley', companyName: 'Bentley' },
  ]);
  await t.db.insert(products).values([
    { id: P_SOURCE, slug: 'revit', name: 'Revit' },
    { id: P_TARGET, slug: 'microstation', name: 'MicroStation' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_SOURCE, vendorId: VENDOR_A, isPrimary: true },
    { productId: P_TARGET, vendorId: VENDOR_B, isPrimary: true },
  ]);
  await t.db.insert(integrations).values({
    id: I_MAIN,
    name: 'Revit for MicroStation',
    sourceProductId: P_SOURCE,
    targetProductId: P_TARGET,
    direction: 'a_to_b',
    builtByVendorId: VENDOR_B,
  });
  await t.db.insert(profiles).values([
    { id: SEAT_A, role: 'vendor_admin', vendorId: VENDOR_A },
    { id: SEAT_B, role: 'vendor_admin', vendorId: VENDOR_B },
    { id: ADMIN_ID, role: 'admin' },
  ]);
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth']) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post(
    '/api/vendor/integrations/:id/contests',
    createSubmitContestHandler(t.factory, () => claimed),
  );
  a.get('/api/admin/contests', createAdminContestsListHandler(t.factory));
  a.patch('/api/admin/contests/:id', createModerateContestHandler(t.factory, fileIssue));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function call(
  auth: AuthzVariables['auth'],
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: JsonBody; waitUntil: ReturnType<typeof vi.fn> }> {
  const execCtx = fakeExecutionContext();
  const init: RequestInit =
    body === undefined
      ? { method }
      : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const res = await app(auth).request(path, init, callEnv, execCtx);
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return {
    status: res.status,
    body: (await res.json()) as JsonBody,
    waitUntil: vi.mocked(execCtx.waitUntil),
  };
}

async function fileContest(
  field = 'name',
  proposed: string | null = 'Revit Link',
): Promise<string> {
  const res = await call(AUTH_A, 'POST', `/api/vendor/integrations/${I_MAIN}/contests`, {
    field,
    proposed_value: proposed,
    reason: 'Per the vendor listing.',
  });
  expect(res.status).toBe(201);
  return res.body.contest.id as string;
}

describe('GET /api/admin/contests', () => {
  it('lists the open AECi queue by default, with both endpoints and the pair path', async () => {
    await fileContest();
    const res = await call(ADMIN, 'GET', '/api/admin/contests');
    expect(res.status).toBe(200);
    expect(() => ListAdminContestsResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.total).toBe(1);
    expect(res.body.data[0]).toMatchObject({
      field: 'name',
      current_value: 'Revit for MicroStation',
      proposed_value: 'Revit Link',
      routed_to: 'aeci',
      status: 'open',
      submitter_vendor: { id: VENDOR_A, name: 'Autodesk' },
      owner_vendor: { id: VENDOR_B, name: 'Bentley' },
      upstream_linear_issue_id: null,
      integration: {
        id: I_MAIN,
        source_product: { slug: 'revit' },
        target_product: { slug: 'microstation' },
        pair_path: '/products/microstation/integrations/revit',
      },
    });
  });

  it('shows owner-routed rows only when asked, and filters by status', async () => {
    claimed = true;
    await fileContest();
    expect((await call(ADMIN, 'GET', '/api/admin/contests')).body.total).toBe(0);
    expect((await call(ADMIN, 'GET', '/api/admin/contests?routed_to=owner')).body.total).toBe(1);
    expect(
      (await call(ADMIN, 'GET', '/api/admin/contests?routed_to=owner&status=accepted')).body.total,
    ).toBe(0);
  });
});

describe('PATCH /api/admin/contests/:id', () => {
  it('accept records the decision, writes NO catalog data, and files the Linear issue', async () => {
    const id = await fileContest();
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, {
      decision: 'accept',
      note: 'Checked against the listing.',
    });
    expect(res.status).toBe(200);
    expect(() => AdminContestSchema.parse(res.body)).not.toThrow();
    expect(res.body).toMatchObject({
      status: 'accepted',
      decision_note: 'Checked against the listing.',
    });

    const [row] = await t.db.select().from(integrationFieldChallenges);
    expect(row).toMatchObject({ status: 'accepted', decidedBy: ADMIN_ID });
    const [integration] = await t.db.select().from(integrations).where(eq(integrations.id, I_MAIN));
    expect(integration!.name).toBe('Revit for MicroStation');
    expect(integration!.maintainedBy).toBe('aeci');

    expect(fileIssue).toHaveBeenCalledTimes(1);
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({
      contestId: id,
      integrationId: I_MAIN,
      field: 'name',
      currentValue: 'Revit for MicroStation',
      acceptedValue: 'Revit Link',
      submitterVendorName: 'Autodesk',
      adminNote: 'Checked against the listing.',
      pairPath: '/products/microstation/integrations/revit',
    });

    const audits = await t.db.select().from(auditLog);
    expect(audits.find((r) => r.action === 'integration.contest.accepted')).toMatchObject({
      actorType: 'admin',
      actorId: ADMIN_ID,
    });
    const notice = audits.find(
      (r) =>
        r.action === NOTIFICATION_SENT_ACTION &&
        (r.metadata as { event: string }).event === 'accepted',
    );
    expect(notice!.metadata).toMatchObject({ kind: 'contest', vendorId: VENDOR_A });
    expect(audits.some((r) => r.action === 'integration.updated')).toBe(false);

    const [instance] = await t.db.select().from(workflowInstances);
    expect(instance).toMatchObject({ currentState: 'accepted', finalOutcome: 'approved' });
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions.map((r) => r.toState)).toEqual(['open', 'accepted']);
  });

  it('decline files no Linear issue', async () => {
    const id = await fileContest();
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'decline' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('declined');
    expect(fileIssue).not.toHaveBeenCalled();
    const [instance] = await t.db.select().from(workflowInstances);
    expect(instance).toMatchObject({ currentState: 'declined', finalOutcome: 'rejected' });
  });

  it('answers 409 CONTEST_ROUTED_TO_OWNER on an owner-routed contest', async () => {
    claimed = true;
    const id = await fileContest();
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'accept' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONTEST_ROUTED_TO_OWNER');
    expect(fileIssue).not.toHaveBeenCalled();
  });

  it('answers 409 CONTEST_NOT_OPEN a second time, and files once', async () => {
    const id = await fileContest();
    await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'accept' });
    const again = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'decline' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CONTEST_NOT_OPEN');
    expect(fileIssue).toHaveBeenCalledTimes(1);
  });

  it('a lost race (withdrawn under it) writes nothing, files nothing, answers 409', async () => {
    const id = await fileContest();
    const count = async () => ({
      audit: (await t.db.select().from(auditLog)).length,
      transitions: (await t.db.select().from(workflowTransitions)).length,
    });
    const before = await count();
    const original = t.db.$client.exclusive.bind(t.db.$client);
    const spy = vi.spyOn(t.db.$client, 'exclusive').mockImplementationOnce((async (
      fn: () => Promise<unknown>,
    ) => {
      await t.db
        .update(integrationFieldChallenges)
        .set({ status: 'withdrawn', updatedAt: new Date(Date.now() + 1000).toISOString() })
        .where(eq(integrationFieldChallenges.id, id));
      return original(fn);
    }) as never);
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'accept' });
    spy.mockRestore();

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONTEST_NOT_OPEN');
    expect(await count()).toEqual(before);
    expect(fileIssue).not.toHaveBeenCalled();
    const [row] = await t.db.select().from(integrationFieldChallenges);
    expect(row).toMatchObject({ status: 'withdrawn', decidedBy: null });
  });

  it('answers 404 for an unknown id', async () => {
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${uuid(999)}`, {
      decision: 'accept',
    });
    expect(res.status).toBe(404);
  });

  it('passes vendor names as labels for an owner contest', async () => {
    const id = await fileContest('owner', VENDOR_A);
    await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'accept' });
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({
      field: 'owner',
      currentValue: VENDOR_B,
      currentLabel: 'Bentley',
      acceptedValue: VENDOR_A,
      acceptedLabel: 'Autodesk',
    });
  });
});

// ─── Authorization, against the real guard ───────────────────────────────────

describe('/api/admin/contests — authorization', () => {
  const SUPABASE_URL = 'https://test-project.supabase.co';
  const AUTHZ_ENV = { ENV: 'staging', SUPABASE_URL } as Env;
  const REVIEWER_ID = uuid(300);

  let jwks: TestJwks;
  beforeAll(async () => {
    jwks = await makeTestJwks();
  });

  function guarded() {
    const guard = { getKey: jwks.getKey, dbFor: t.factory };
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.get('/api/admin/contests', requireAdmin(guard), createAdminContestsListHandler(t.factory));
    a.patch(
      '/api/admin/contests/:id',
      requireAdmin(guard),
      createModerateContestHandler(t.factory, fileIssue),
    );
    return a;
  }

  const request = (path: string, method: 'GET' | 'PATCH', token?: string) =>
    guarded().request(
      path,
      {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(method === 'PATCH' ? { body: JSON.stringify({ decision: 'decline' }) } : {}),
      },
      AUTHZ_ENV,
      fakeExecutionContext(),
    );

  it('401s an anonymous caller on both verbs', async () => {
    expect((await request('/api/admin/contests', 'GET')).status).toBe(401);
    expect((await request(`/api/admin/contests/${uuid(999)}`, 'PATCH')).status).toBe(401);
  });

  it('403s a signed-in non-admin on both verbs, and decides nothing', async () => {
    const id = await fileContest();
    await t.db.insert(profiles).values({ id: REVIEWER_ID, role: 'reviewer' });
    const token = await jwks.mintToken({ sub: REVIEWER_ID, supabaseUrl: SUPABASE_URL });
    expect((await request('/api/admin/contests', 'GET', token)).status).toBe(403);
    expect((await request(`/api/admin/contests/${id}`, 'PATCH', token)).status).toBe(403);
    const [row] = await t.db
      .select()
      .from(integrationFieldChallenges)
      .where(eq(integrationFieldChallenges.id, id));
    expect(row!.status).toBe('open');
  });

  it('403s a vendor seat, which is signed in but not an admin', async () => {
    const token = await jwks.mintToken({ sub: SEAT_A, supabaseUrl: SUPABASE_URL });
    expect((await request('/api/admin/contests', 'GET', token)).status).toBe(403);
  });

  it('lets an admin through', async () => {
    const token = await jwks.mintToken({ sub: ADMIN_ID, supabaseUrl: SUPABASE_URL });
    expect((await request('/api/admin/contests', 'GET', token)).status).toBe(200);
  });
});

// ─── AECI-1005: what an AECi accept writes once ownership exists ─────────────

const CLAIMED_AT = '2026-09-20T00:00:00.000Z';

async function setIntegration(values: Partial<typeof integrations.$inferInsert>) {
  await t.db.update(integrations).set(values).where(eq(integrations.id, I_MAIN));
}
const integrationRow = async () =>
  (await t.db.query.integrations.findFirst({ where: eq(integrations.id, I_MAIN) }))!;
// AECI-1191: an accept that changes a vendor-held value requires a note, so the
// owned-row helper always sends one. The no-note cases are pinned explicitly below.
const ACCEPT_NOTE = 'The vendor showed the listing is wrong.';
// AECI-1628: an accept that writes a claimed row's content here is recorded as AECi's
// correction, so it names a source. The helper always sends one; an accept that records
// nothing ignores it. The no-source case is pinned below.
const ACCEPT_SOURCE = 'https://vendor.example/listing-evidence';
const accept = (
  id: string,
  note: string | null = ACCEPT_NOTE,
  sourceUrl: string | null = ACCEPT_SOURCE,
) =>
  call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, {
    decision: 'accept',
    ...(note === null ? {} : { note }),
    ...(sourceUrl === null ? {} : { sourceUrl }),
  });
const auditActions = async () => (await t.db.select().from(auditLog)).map((r) => r.action);

describe('PATCH /api/admin/contests/:id — the note on a vendor-held overwrite (AECI-1191)', () => {
  const contestRow = async (id: string) =>
    (await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, id),
    }))!;

  it.each([
    ['no note', null],
    ['a blank note', '   '],
  ])('refuses a claimed content accept with %s, and writes nothing', async (_label, note) => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    const res = await accept(id, note);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    expect((await integrationRow()).name).toBe('Revit for MicroStation');
    expect((await contestRow(id)).status).toBe('open');
    // Only the submit's own row: the refused accept wrote nothing.
    expect(await auditActions()).toEqual(['integration.contest.submitted']);
    expect(fileIssue).not.toHaveBeenCalled();
  });

  it('refuses an owner reassign off a claimed row with no note', async () => {
    await setIntegration({ claimedAt: CLAIMED_AT });
    const id = await fileContest('owner', null);
    expect((await accept(id, null)).status).toBe(400);
    expect((await integrationRow()).builtByVendorId).toBe(VENDOR_B);
    // Only the submit's own row: the refused accept wrote nothing.
    expect(await auditActions()).toEqual(['integration.contest.submitted']);
  });

  it('AECI-1235: an owner accept naming the holder keeps its claim, re-routes nothing, needs no note', async () => {
    // A files "B owns it" while the row is unclaimed, so it routes to AECi.
    await setIntegration({ builtByVendorId: null });
    const id = await fileContest('owner', VENDOR_B);
    // B later claims the row, and A files a content contest that B decides.
    await setIntegration({ builtByVendorId: VENDOR_B, claimedAt: CLAIMED_AT });
    claimed = true;
    const ownerRouted = await fileContest('name', 'Revit Link');
    expect((await contestRow(ownerRouted)).routedTo).toBe('owner');
    const listed = (await call(ADMIN, 'GET', '/api/admin/contests')).body.data as JsonBody[];
    expect(listed.find((r) => r.id === id)).toMatchObject({ accept_note_required: false });
    // The plan holds only the integration-state sentinel: no write, so no purge or sync.
    const plan = await planAcceptWrites(
      t.db,
      await contestRow(id),
      { actorId: ADMIN_ID, actorType: 'admin' },
      CLAIMED_AT,
    );
    expect(plan).toMatchObject({ appliedMode: 'owner-recorded', wroteHere: false, tags: [] });
    expect(plan.stmts).toHaveLength(1);

    const res = await accept(id, null);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');

    const row = await integrationRow();
    expect(row.builtByVendorId).toBe(VENDOR_B);
    expect(row.claimedAt).toBe(CLAIMED_AT);
    expect(await contestRow(ownerRouted)).toMatchObject({ routedTo: 'owner', status: 'open' });
    const audits = await t.db.select().from(auditLog);
    const actions = audits.map((r) => r.action);
    expect(actions).not.toContain('integration.updated');
    expect(actions).not.toContain('integration.claimed');
    expect(actions).not.toContain('integration.contest.rerouted');
    expect(audits.some((r) => (r.metadata as { kind?: string }).kind === 'aeci_override')).toBe(
      false,
    );
    const decision = audits.find((r) => r.action === 'integration.contest.accepted');
    expect(decision!.metadata).toMatchObject({ appliedMode: 'owner-recorded' });
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({ appliedMode: 'owner-recorded' });
  });

  it('writes the note into the decision audit row as metadata.reason, and keeps decision_note', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    expect((await accept(id)).status).toBe(200);
    const decision = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'integration.contest.accepted',
    );
    expect(decision!.metadata).toMatchObject({ appliedMode: 'applied-here', reason: ACCEPT_NOTE });
    expect((await contestRow(id)).decisionNote).toBe(ACCEPT_NOTE);
  });

  it('stamps the decision and its catalog write with the OWNER, never the submitter (AECI-1192)', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    expect((await contestRow(id)).ownerVendorId).toBe(VENDOR_B);
    expect((await accept(id)).status).toBe(200);
    const audits = await t.db.select().from(auditLog);
    // The vendor-actor submission names the vendor that filed it.
    const submitted = audits.find((r) => r.action === 'integration.contest.submitted');
    expect(submitted).toMatchObject({ vendorId: VENDOR_A, vendorEntitlementStatus: 'none' });
    // The AECi decision and the field it overwrote are about the owner's row.
    for (const action of ['integration.contest.accepted', 'integration.updated']) {
      const row = audits.find((r) => r.action === action);
      expect(row, action).toMatchObject({
        vendorId: VENDOR_B,
        vendorTier: 'none',
        vendorEntitlementStatus: 'none',
      });
    }
    // The submitter stays a role key in metadata.
    const decision = audits.find((r) => r.action === 'integration.contest.accepted');
    expect(decision!.metadata).toMatchObject({ submitterVendorId: VENDOR_A });
  });

  it('AECI-1159: marks the reason vendor-visible and keeps the internal note on the decision row', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    const NOTE = 'Evidence in the shared drive.';
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, {
      decision: 'accept',
      note: ACCEPT_NOTE,
      internalNote: NOTE,
      sourceUrl: ACCEPT_SOURCE,
    });
    expect(res.status).toBe(200);
    const audits = await t.db.select().from(auditLog);
    const decision = audits.find((r) => r.action === 'integration.contest.accepted');
    expect(decision!.metadata).toMatchObject({
      reason: ACCEPT_NOTE,
      reasonVisibility: 'vendor',
      internalNote: NOTE,
    });
    // The note is on the decision row alone. The contest keeps the decision note.
    const withNote = audits.filter((r) => JSON.stringify(r.metadata).includes(NOTE));
    expect(withNote.map((r) => r.id)).toEqual([decision!.id]);
    expect((await contestRow(id)).decisionNote).toBe(ACCEPT_NOTE);
    expect(JSON.stringify(res.body)).not.toContain(NOTE);
  });

  it('AECI-1159: tells the displaced owner, with the reason, in the decision batch', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    expect((await accept(id)).status).toBe(200);
    const notices = (await t.db.select().from(auditLog)).filter(
      (r) => r.action === 'notification.sent',
    );
    const override = notices.find(
      (r) => (r.metadata as { kind?: string }).kind === 'aeci_override',
    );
    expect(override).toMatchObject({ vendorId: VENDOR_B, entityId: I_MAIN });
    expect(override!.metadata).toMatchObject({
      notificationId: 'portal-field-overridden-by-aeci',
      event: 'field_overridden',
      vendorId: VENDOR_B,
      reason: ACCEPT_NOTE,
      reasonVisibility: 'vendor',
      integrationId: I_MAIN,
      field: 'name',
    });
    // The submitter's own notice is the decision, and it is not an override row.
    const submitterRows = notices.filter(
      (r) => (r.metadata as { vendorId?: string }).vendorId === VENDOR_A,
    );
    expect(submitterRows.map((r) => (r.metadata as { kind: string }).kind)).toEqual(['contest']);
  });

  it('AECI-1159: the displaced owner on a reassign is told too', async () => {
    await setIntegration({ claimedAt: CLAIMED_AT });
    const id = await fileContest('owner', null);
    expect((await accept(id)).status).toBe(200);
    const override = (await t.db.select().from(auditLog)).find(
      (r) => (r.metadata as { kind?: string }).kind === 'aeci_override',
    );
    expect(override!.metadata).toMatchObject({ vendorId: VENDOR_B, field: 'owner' });
  });

  it('AECI-1159: an accept that overwrites nothing vendor-held tells no owner', async () => {
    const id = await fileContest('name', 'Revit Link');
    expect((await accept(id)).status).toBe(200);
    const override = (await t.db.select().from(auditLog)).find(
      (r) => (r.metadata as { kind?: string }).kind === 'aeci_override',
    );
    expect(override).toBeUndefined();
  });

  it('still accepts an unclaimed row with no note', async () => {
    const id = await fileContest('name', 'Revit Link');
    expect((await accept(id, null)).status).toBe(200);
    const decision = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'integration.contest.accepted',
    );
    expect(decision!.metadata).not.toHaveProperty('reason');
  });

  it('reports accept_note_required on the list with the same rule', async () => {
    await fileContest('name', 'Revit Link');
    expect((await call(ADMIN, 'GET', '/api/admin/contests')).body.data[0]).toMatchObject({
      accept_note_required: false,
    });
    await setIntegration({ claimedAt: CLAIMED_AT });
    expect((await call(ADMIN, 'GET', '/api/admin/contests')).body.data[0]).toMatchObject({
      accept_note_required: true,
    });
  });
});

// AECI-1628 (§11b.6, §11d.5): an accept that writes a claimed row's content here is
// recorded as AECi's correction, a row born lifted, so it captions and never locks.
describe('PATCH /api/admin/contests/:id — the correction record (AECI-1628)', () => {
  const records = () => t.db.select().from(fieldOverrides);

  it('writes a pre-lifted record in the decision batch, with the source and the reason', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    expect((await accept(id)).status).toBe(200);
    const [record, ...rest] = await records();
    expect(rest).toEqual([]);
    expect(record).toMatchObject({
      entityType: 'integration',
      entityId: I_MAIN,
      field: 'name',
      value: 'Revit Link',
      sourceUrl: ACCEPT_SOURCE,
      reason: ACCEPT_NOTE,
      vendorId: VENDOR_B,
      setBy: ADMIN_ID,
      liftedBy: ADMIN_ID,
      liftReason: 'record-only',
    });
    expect(record!.liftedAt).toBe(record!.setAt);
    const updated = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'integration.updated',
    );
    expect(updated!.metadata).toMatchObject({
      reason: 'contest-accepted',
      overrideId: record!.id,
      sourceUrl: ACCEPT_SOURCE,
    });
  });

  it('refuses the accept without a source, and writes nothing', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    const res = await accept(id, ACCEPT_NOTE, null);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: { code: 'VALIDATION_FAILED', field: 'sourceUrl' },
    });
    expect((await integrationRow()).name).toBe('Revit for MicroStation');
    expect(await records()).toEqual([]);
    expect(await auditActions()).toEqual(['integration.contest.submitted']);
    expect(fileIssue).not.toHaveBeenCalled();
  });

  it('refuses a source that is not https', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    const res = await accept(id, ACCEPT_NOTE, 'http://vendor.example/listing');
    expect(res.status).toBe(400);
    expect(await records()).toEqual([]);
  });

  it('records nothing on an unclaimed row, which needs no source', async () => {
    const id = await fileContest('name', 'Revit Link');
    expect((await accept(id, null, null)).status).toBe(200);
    expect(await records()).toEqual([]);
  });

  it.each([
    ['an owner reassign', null],
    ['an owner approval', VENDOR_A],
  ])('records nothing on %s off a claimed row: no field value changed', async (_label, owner) => {
    await setIntegration({ claimedAt: CLAIMED_AT });
    const id = await fileContest('owner', owner);
    expect((await accept(id, ACCEPT_NOTE, null)).status).toBe(200);
    expect((await integrationRow()).builtByVendorId).toBe(owner);
    expect(await records()).toEqual([]);
  });

  it('reports accept_source_required on the list with the same rule', async () => {
    await fileContest('name', 'Revit Link');
    const first = async () => (await call(ADMIN, 'GET', '/api/admin/contests')).body.data[0];
    expect(await first()).toMatchObject({ accept_source_required: false });
    await setIntegration({ claimedAt: CLAIMED_AT });
    expect(await first()).toMatchObject({ accept_source_required: true });
  });

  it('does not flag an owner contest on a claimed row as needing a source', async () => {
    await setIntegration({ claimedAt: CLAIMED_AT });
    await fileContest('owner', null);
    expect((await call(ADMIN, 'GET', '/api/admin/contests')).body.data[0]).toMatchObject({
      accept_note_required: true,
      accept_source_required: false,
    });
  });
});

describe('PATCH /api/admin/contests/:id — the edit stamp (AECI-1614)', () => {
  it('does not stamp an AECi content accept: the value is AECi’s write', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    expect((await accept(id)).status).toBe(200);
    expect((await integrationRow()).vendorEditedAt).toBeNull();
  });

  it('clears the stamp when AECi reassigns a claimed row away, keeping promote honest', async () => {
    await setIntegration({ claimedAt: CLAIMED_AT, vendorEditedAt: CLAIMED_AT });
    const id = await fileContest('owner', null);
    expect((await accept(id)).status).toBe(200);
    const row = await integrationRow();
    expect(row).toMatchObject({ builtByVendorId: null, claimedAt: null });
    expect(row.vendorEditedAt).toBeNull();
  });

  it('clears the stamp when a claim moves to the submitter', async () => {
    const moved = await fileContest('owner', VENDOR_A);
    await setIntegration({
      builtByVendorId: VENDOR_B,
      claimedAt: CLAIMED_AT,
      vendorEditedAt: CLAIMED_AT,
    });
    expect((await accept(moved)).status).toBe(200);
    expect((await integrationRow()).vendorEditedAt).toBeNull();
  });
});

describe('PATCH /api/admin/contests/:id — accepts on owned rows (AECI-1005)', () => {
  it('applies a content value here when the row is claimed, and says so on the issue', async () => {
    const id = await fileContest('name', 'Revit Link');
    // Filed while unclaimed (so routed to AECi), then the owner claimed it.
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    const res = await accept(id);
    expect(res.status).toBe(200);
    expect((await integrationRow()).name).toBe('Revit Link');
    const updated = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'integration.updated',
    );
    expect(updated).toMatchObject({ actorId: ADMIN_ID, entityId: I_MAIN });
    expect(updated!.metadata).toMatchObject({ reason: 'contest-accepted', contestId: id });
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({ appliedMode: 'applied-here' });
    const decision = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'integration.contest.accepted',
    );
    expect(decision!.metadata).toMatchObject({ appliedMode: 'applied-here' });
  });

  it('writes nothing here for a content accept on an unclaimed row (unchanged)', async () => {
    const id = await fileContest('name', 'Revit Link');
    await accept(id);
    expect((await integrationRow()).name).toBe('Revit for MicroStation');
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({ appliedMode: 'upstream-only' });
  });

  it('approves an owner-unknown claim: owner + claimed_at + transfer, one batch (decision 11)', async () => {
    await setIntegration({ builtByVendorId: null });
    const id = await fileContest('owner', VENDOR_A);
    const res = await accept(id);
    expect(res.status).toBe(200);
    const row = await integrationRow();
    expect(row).toMatchObject({ builtByVendorId: VENDOR_A, maintainedBy: 'vendor' });
    expect(row.claimedAt).not.toBeNull();
    expect(row.lastReviewedAt).toBe(row.claimedAt);
    const audits = await t.db.select().from(auditLog);
    const claimedAudit = audits.find((r) => r.action === 'integration.claimed');
    expect(claimedAudit!.metadata).toMatchObject({ reason: 'owner-approved', contestId: id });
    // The other endpoint vendor is told, like an owner's own claim.
    const claimNotice = audits.find(
      (r) =>
        r.action === NOTIFICATION_SENT_ACTION &&
        (r.metadata as { kind: string }).kind === 'integration_claim',
    );
    expect(claimNotice!.metadata).toMatchObject({ vendorId: VENDOR_B, ownerVendorId: VENDOR_A });
    // AECI-1192: the owner stamp never clobbers a notice's RECIPIENT.
    expect(claimNotice!.vendorId).toBe(VENDOR_B);
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({
      field: 'owner',
      appliedMode: 'owner-recorded',
    });
  });

  it('records the owner and the claim on a connector-powered row too (AECI-1092 ruling C)', async () => {
    // Decision 9's v1 exception is retired: an admin owner-approval writes the owner
    // and `claimed_at` on a connector-powered row exactly as on any other row.
    await setIntegration({ builtByVendorId: null, mechanismKind: 'iPaaS' });
    const id = await fileContest('owner', VENDOR_A);
    const res = await accept(id);
    expect(res.status).toBe(200);
    const row = await integrationRow();
    expect(row.builtByVendorId).toBe(VENDOR_A);
    expect(row.claimedAt).not.toBeNull();
    expect(row.maintainedBy).toBe('vendor');
    expect(await auditActions()).toContain('integration.claimed');
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({ appliedMode: 'owner-recorded' });
  });

  it('reassigns a claimed row to someone else and clears claimed_at', async () => {
    await setIntegration({ claimedAt: CLAIMED_AT });
    // Owned by B and claimed; A says "neither endpoint vendor offers it".
    const id = await fileContest('owner', null);
    const res = await accept(id);
    expect(res.status).toBe(200);
    const row = await integrationRow();
    expect(row.builtByVendorId).toBeNull();
    expect(row.claimedAt).toBeNull();
    const updated = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'integration.updated',
    );
    expect(updated!.metadata).toMatchObject({ reason: 'owner-reassigned' });
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({ appliedMode: 'owner-recorded' });
  });

  it("re-routes the old owner's open contests to AECi when it reassigns the row (AECI-1005 review)", async () => {
    await setIntegration({ claimedAt: CLAIMED_AT });
    claimed = true;
    const ownerRouted = await fileContest('name', 'Revit Link');
    const [first] = await t.db.select().from(integrationFieldChallenges);
    expect(first!.routedTo).toBe('owner');
    // The owner field always routes to AECi; accepting "neither" reassigns the row.
    const reassign = await fileContest('owner', null);
    expect((await accept(reassign)).status).toBe(200);

    const rerouted = await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, ownerRouted),
    });
    expect(rerouted).toMatchObject({ routedTo: 'aeci', status: 'open' });
    const audits = await t.db.select().from(auditLog);
    expect(
      audits.find((r) => r.action === 'integration.contest.rerouted' && r.entityId === ownerRouted),
    ).toBeDefined();
    const transitions = await t.db
      .select()
      .from(workflowTransitions)
      .where(eq(workflowTransitions.workflowId, rerouted!.workflowId!));
    expect(transitions.map((r) => r.toState)).toEqual(['open', 'open']);
    // And it now sits in the AECi queue.
    expect((await readAdminQueueCounts(t.db)).pending_contests).toBe(1);
  });

  it('writes nothing for an owner reassignment on an unclaimed row (promote carries it)', async () => {
    const id = await fileContest('owner', null);
    await accept(id);
    expect((await integrationRow()).builtByVendorId).toBe(VENDOR_B);
    expect(fileIssue.mock.calls[0]![2]).toMatchObject({ appliedMode: 'upstream-only' });
  });

  it('lets AECi decide a STRANDED owner-routed contest (owner vendor gone)', async () => {
    claimed = true;
    const id = await fileContest('name', 'Revit Link');
    await t.db
      .update(integrationFieldChallenges)
      .set({ ownerVendorId: null })
      .where(eq(integrationFieldChallenges.id, id));
    // It badges the queue, because AECi is now its decider.
    expect((await readAdminQueueCounts(t.db)).pending_contests).toBe(1);
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'decline' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('declined');
    const decision = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'integration.contest.declined',
    );
    expect(decision).toBeDefined();
  });

  it('aborts the whole decision when the row is claimed between read and commit', async () => {
    const id = await fileContest('name', 'Revit Link');
    let injections = 0;
    const racing = racingFactory(t.factory, async () => {
      injections += 1;
      await t.run('UPDATE integrations SET claimed_at = ? WHERE id = ?', CLAIMED_AT, I_MAIN);
    });
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', ADMIN);
      await next();
    });
    a.patch('/api/admin/contests/:id', createModerateContestHandler(racing, fileIssue));
    const res = await a.request(
      `/api/admin/contests/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ decision: 'accept', note: ACCEPT_NOTE, sourceUrl: ACCEPT_SOURCE }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as JsonBody).error.code).toBe('CONTEST_INTEGRATION_CHANGED');
    const [contest] = await t.db.select().from(integrationFieldChallenges);
    expect(contest!.status).toBe('open');
    expect(await auditActions()).not.toContain('integration.contest.accepted');
    expect(fileIssue).not.toHaveBeenCalled();
    expect(injections).toBe(1);
    // A later plain request must not run the race again (AECI-1111). The old
    // in-place wrapper stayed on the shared client, so this decline re-ran it.
    await t.run('UPDATE integrations SET claimed_at = NULL WHERE id = ?', I_MAIN);
    const decline = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, {
      decision: 'decline',
    });
    expect(decline.status).toBe(200);
    expect(injections).toBe(1);
    expect((await integrationRow()).claimedAt).toBeNull();
  });
});

describe('PATCH /api/admin/contests/:id — a stale accept on a claimed row (AECI-1006)', () => {
  it('refuses with 409 CONTEST_VALUE_STALE when the owner edited the field since submit, and writes nothing', async () => {
    const id = await fileContest('name', 'Revit Link');
    // Claimed, then the owner edited the name itself.
    await setIntegration({ claimedAt: CLAIMED_AT, name: 'Owner’s own name' });
    const res = await accept(id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONTEST_VALUE_STALE');
    expect((await integrationRow()).name).toBe('Owner’s own name');
    const [contest] = await t.db.select().from(integrationFieldChallenges);
    expect(contest!.status).toBe('open');
    expect(await auditActions()).not.toContain('integration.contest.accepted');
    expect(fileIssue).not.toHaveBeenCalled();
  });

  it('still lets the admin decline a stale contest', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, name: 'Owner’s own name' });
    const res = await call(ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'decline' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('declined');
  });

  it('treats a recorded null as a value: a null that became set is stale', async () => {
    // `pricing_model`: a nullable field the portal still offers (AECI-1155 withdrew
    // `website`, the field this case used before).
    const id = await fileContest('pricing_model', 'Free');
    await setIntegration({ claimedAt: CLAIMED_AT, pricingModel: 'Subscription' });
    expect((await accept(id)).body.error.code).toBe('CONTEST_VALUE_STALE');
  });

  it('is not stale on an unclaimed row, which writes nothing here on accept', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ name: 'Changed by promote' });
    expect((await accept(id)).status).toBe(200);
  });

  it('refuses in the batch when the owner edits between the pre-read and the batch', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT });
    const injected: number[] = [];
    const racing = createModerateContestHandler(
      racingFactory(t.factory, async (attempt) => {
        injected.push(attempt);
        if (attempt === 1) {
          await t.run(`UPDATE integrations SET name = ? WHERE id = ?`, 'Late owner edit', I_MAIN);
        }
      }),
      fileIssue,
    );
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', ADMIN);
      await next();
    });
    a.patch('/api/admin/contests/:id', racing);
    const res = await a.request(
      `/api/admin/contests/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ decision: 'accept', note: ACCEPT_NOTE, sourceUrl: ACCEPT_SOURCE }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as JsonBody).error.code).toBe('CONTEST_VALUE_STALE');
    expect((await integrationRow()).name).toBe('Late owner edit');
    const [contest] = await t.db.select().from(integrationFieldChallenges);
    expect(contest!.status).toBe('open');
    // The handler batched once, and the race ran once.
    expect(injected).toEqual([1]);
  });

  it('shows the live value beside the recorded one, and flags it stale, on the queue', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, name: 'Owner’s own name' });
    const res = await call(ADMIN, 'GET', '/api/admin/contests');
    expect(() => ListAdminContestsResponseSchema.parse(res.body)).not.toThrow();
    const row = res.body.data.find((c: JsonBody) => c.id === id);
    expect(row).toMatchObject({
      current_value: 'Revit for MicroStation',
      live_value: 'Owner’s own name',
      value_stale: true,
    });
  });

  it('reports a fresh contest as not stale, with the live value equal to the recorded one', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT });
    const row = (await call(ADMIN, 'GET', '/api/admin/contests')).body.data.find(
      (c: JsonBody) => c.id === id,
    );
    expect(row).toMatchObject({ live_value: 'Revit for MicroStation', value_stale: false });
  });
});

// ─── AECI-1413: the review-app mirror message ────────────────────────────────

describe('PATCH /api/admin/contests/:id — the review-app mirror message (AECI-1413)', () => {
  async function decide(id: string) {
    const ownershipSend = vi.fn().mockResolvedValue(undefined);
    const execCtx = fakeExecutionContext();
    const env = {
      ...TEST_ENV,
      OWNERSHIP_SYNC_QUEUE: { send: ownershipSend, sendBatch: vi.fn() },
      REVIEW_APP_MIRROR_SCHEMA: '2',
    } as unknown as Env;
    const res = await app(ADMIN).request(
      `/api/admin/contests/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ decision: 'accept', note: ACCEPT_NOTE, sourceUrl: ACCEPT_SOURCE }),
        headers: { 'content-type': 'application/json' },
      },
      env,
      execCtx,
    );
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    return { status: res.status, ownershipSend };
  }
  const own = (vendorId: string) =>
    t.db.update(vendors).set({ ownedAt: CLAIMED_AT }).where(eq(vendors.id, vendorId));

  it('an accept that writes an owned row here enqueues admin_edit for its owned vendor', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    await own(VENDOR_B);
    const { status, ownershipSend } = await decide(id);
    expect(status).toBe(200);
    expect((await integrationRow()).name).toBe('Revit Link');
    expect(ownershipSend).toHaveBeenCalledOnce();
    expect(ownershipSend).toHaveBeenCalledWith({
      vendorId: VENDOR_B,
      reason: 'admin_edit',
      enqueuedAt: expect.any(String),
    });
  });

  it('an upstream-only accept writes nothing here and enqueues nothing', async () => {
    const id = await fileContest('name', 'Revit Link');
    await own(VENDOR_B);
    const { status, ownershipSend } = await decide(id);
    expect(status).toBe(200);
    expect((await integrationRow()).name).toBe('Revit for MicroStation');
    expect(ownershipSend).not.toHaveBeenCalled();
  });
});

// ─── AECI-1661: private threads close when the accept makes the row connector-powered ──

describe('PATCH /api/admin/contests/:id — threads close when the row becomes connector-powered (AECI-1661)', () => {
  const DO = uuid(300);
  const CLAIM_1 = uuid(301);
  const CLAIM_2 = uuid(302);
  const THREAD_1 = uuid(310);
  const THREAD_2 = uuid(311);

  async function seedThread(opts: { closedReason?: 'retired' } = {}) {
    await t.db.insert(taxonomyDataObjects).values({ id: DO, slug: 'rfis', name: 'RFIs' });
    await t.db.insert(claims).values([
      { id: CLAIM_1, integrationId: I_MAIN, dataObjectId: DO, direction: 'a_to_b' },
      { id: CLAIM_2, integrationId: I_MAIN, dataObjectId: DO, direction: 'b_to_a' },
    ]);
    await t.db.insert(claimThreads).values({
      id: THREAD_1,
      claimId: CLAIM_1,
      vendorAId: VENDOR_A,
      vendorBId: VENDOR_B,
      ...(opts.closedReason
        ? { closedAt: '2026-10-01T00:00:00.000Z', closedReason: opts.closedReason }
        : {}),
    });
    await t.db.insert(claimThreadMessages).values({
      id: uuid(320),
      threadId: THREAD_1,
      authorVendorId: VENDOR_A,
      body: 'Is this right?',
    });
  }
  const threadRow = async (id = THREAD_1) =>
    (await t.db.query.claimThreads.findFirst({ where: eq(claimThreads.id, id) }))!;
  const closedRows = async () =>
    (await t.db.select().from(auditLog)).filter((r) => r.action === 'thread.closed');
  const closeNotices = async () =>
    (await t.db.select().from(auditLog)).filter(
      (r) =>
        r.action === NOTIFICATION_SENT_ACTION &&
        (r.metadata as { kind?: string } | null)?.kind === 'thread_closed',
    );

  it.each(['iPaaS', 'integrator'])(
    'mechanism_kind → %s closes the open thread not_attestable, naming the admin',
    async (kind) => {
      await seedThread();
      const id = await fileContest('mechanism_kind', kind);
      await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
      const res = await accept(id);
      expect(res.status).toBe(200);
      expect((await integrationRow()).mechanismKind).toBe(kind);

      const closed = await threadRow();
      expect(closed.closedReason).toBe('not_attestable');
      expect(closed.closedAt).not.toBeNull();
      expect(await t.db.select().from(claimThreadMessages)).toHaveLength(1);

      const rows = await closedRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorId: ADMIN_ID,
        actorType: 'admin',
        entityId: THREAD_1,
        metadata: {
          integrationId: I_MAIN,
          cause: 'became_connector_powered',
          claimId: CLAIM_1,
          closedReason: 'not_attestable',
        },
      });
      const notices = await closeNotices();
      expect(notices.map((n) => (n.metadata as { vendorId: string }).vendorId).sort()).toEqual(
        [VENDOR_A, VENDOR_B].sort(),
      );
      expect(await auditActions()).toContain('integration.contest.accepted');
    },
  );

  it('leaves a thread that is already closed alone', async () => {
    await seedThread({ closedReason: 'retired' });
    const id = await fileContest('mechanism_kind', 'iPaaS');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    expect((await accept(id)).status).toBe(200);
    expect((await threadRow()).closedReason).toBe('retired');
    expect(await closedRows()).toEqual([]);
    expect(await closeNotices()).toEqual([]);
  });

  it('closes nothing when the accepted kind is not connector-powered', async () => {
    await seedThread();
    const id = await fileContest('mechanism_kind', 'webhook');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    expect((await accept(id)).status).toBe(200);
    expect((await threadRow()).closedAt).toBeNull();
    expect(await closedRows()).toEqual([]);
  });

  it('closes nothing on an unclaimed row, where the accept writes nothing here', async () => {
    await seedThread();
    const id = await fileContest('mechanism_kind', 'iPaaS');
    expect((await accept(id)).status).toBe(200);
    expect((await threadRow()).closedAt).toBeNull();
    expect(await closedRows()).toEqual([]);
  });

  it('answers CONTEST_NOT_OPEN, not a thread race, to the loser of two accepts', async () => {
    await seedThread();
    const id = await fileContest('mechanism_kind', 'iPaaS');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    const racing = racingFactory(t.factory, async (attempt) => {
      if (attempt !== 1) return;
      // The winning admin's accept: contest decided, thread closed.
      await t.run(`UPDATE integration_field_challenges SET status = 'accepted' WHERE id = ?`, id);
      await t.run(
        `UPDATE claim_threads SET closed_at = ?, closed_reason = 'not_attestable' WHERE id = ?`,
        '2026-11-01T00:00:00.000Z',
        THREAD_1,
      );
    });
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', ADMIN);
      await next();
    });
    a.patch('/api/admin/contests/:id', createModerateContestHandler(racing, fileIssue));
    const res = await a.request(
      `/api/admin/contests/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ decision: 'accept', note: ACCEPT_NOTE, sourceUrl: ACCEPT_SOURCE }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as JsonBody).error.code).toBe('CONTEST_NOT_OPEN');
  });

  it('aborts with 409 CONTEST_INTEGRATION_CHANGED when a thread opens between read and batch', async () => {
    await seedThread();
    const id = await fileContest('mechanism_kind', 'iPaaS');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    const before = (await integrationRow()).mechanismKind;
    const racing = racingFactory(t.factory, async (attempt) => {
      if (attempt !== 1) return;
      await t.run(
        `INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, created_at) VALUES (?, ?, ?, ?, ?)`,
        THREAD_2,
        CLAIM_2,
        VENDOR_A,
        VENDOR_B,
        '2026-11-01T00:00:00.000Z',
      );
    });
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', ADMIN);
      await next();
    });
    a.patch('/api/admin/contests/:id', createModerateContestHandler(racing, fileIssue));
    const res = await a.request(
      `/api/admin/contests/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ decision: 'accept', note: ACCEPT_NOTE, sourceUrl: ACCEPT_SOURCE }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as JsonBody;
    expect(body.error.code).toBe('CONTEST_INTEGRATION_CHANGED');
    expect(body.error.message).toMatch(/private thread/);
    const [contest] = await t.db.select().from(integrationFieldChallenges);
    expect(contest!.status).toBe('open');
    expect((await integrationRow()).mechanismKind).toBe(before);
    expect((await threadRow()).closedAt).toBeNull();
    expect((await threadRow(THREAD_2)).closedAt).toBeNull();
    expect(await closedRows()).toEqual([]);
    expect(await closeNotices()).toEqual([]);
    expect(fileIssue).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/admin/contests/:id — the cache purge (AECI-2352)', () => {
  // A module page carries its platform's `product:` tag (`STAGE_1_5_SPEC.md` §14.12), so a
  // purge that misses an endpoint leaves every module page of that platform stale.
  const send = vi.fn();
  beforeEach(() => {
    send.mockReset().mockResolvedValue(undefined);
    callEnv = { ...TEST_ENV, CACHE_PURGE_QUEUE: { send } } as unknown as Env;
  });
  afterEach(() => {
    callEnv = TEST_ENV as Env;
  });
  const sentTags = () => send.mock.calls.flatMap((c) => (c[0] as { tags: string[] }).tags);

  it('purges the pair and both endpoints when an accept writes the row here', async () => {
    const id = await fileContest('name', 'Revit Link');
    await setIntegration({ claimedAt: CLAIMED_AT, maintainedBy: 'vendor' });
    send.mockClear();

    expect((await accept(id)).status).toBe(200);

    expect(sentTags()).toEqual(
      expect.arrayContaining(['pair:microstation__revit', 'product:revit', 'product:microstation']),
    );
  });

  it('purges both endpoints when an owner-unknown claim is approved', async () => {
    await setIntegration({ builtByVendorId: null });
    const id = await fileContest('owner', VENDOR_A);
    send.mockClear();

    expect((await accept(id)).status).toBe(200);

    expect(sentTags()).toEqual(
      expect.arrayContaining(['pair:microstation__revit', 'product:revit', 'product:microstation']),
    );
  });

  it('purges nothing for an accept that writes nothing here', async () => {
    const id = await fileContest('name', 'Revit Link');
    send.mockClear();

    expect((await accept(id)).status).toBe(200);

    expect(send).not.toHaveBeenCalled();
  });
});
