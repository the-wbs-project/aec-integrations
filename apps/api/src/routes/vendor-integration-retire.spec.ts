/**
 * `POST /api/vendor/integrations/:id/retire` and `/restore` (AECI-1010 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6).
 *
 * Real migrations on in-memory SQLite with `db.batch` shimmed onto one transaction,
 * so the guarded UPDATE, the race sentinels, the contest closes and the
 * audit-in-batch rule all run for real. The read side (a retired row counts nowhere)
 * is `lib/count-lockstep.spec.ts`.
 */

import {
  ListVendorNotificationsResponseSchema,
  RetireIntegrationResponseSchema,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/algolia-sync', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/algolia-sync')>();
  return { ...real, syncIndexTargets: vi.fn(async () => []) };
});

import {
  auditLog,
  claimThreadMessages,
  claimThreads,
  claims,
  gscRecrawlQueue,
  indexnowQueue,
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
import { syncIndexTargets, type IndexTargetIds } from '../lib/algolia-sync';
import { resetAlgoliaWriteGuardWarning } from '../lib/algolia-write-guard';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import type { AuthzVariables } from '../lib/authz';
import {
  INTEGRATION_RESTORED_ACTION,
  INTEGRATION_RETIRED_ACTION,
  RETIRE_CLOSED_CONTEST_REASON,
} from '../lib/integration-retire';
import { makeTestDb, type TestDb } from '../test/d1';
import { expectVendorCauses } from '../test/recrawl-causes';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { racingFactory } from '../test/racing-factory';
import { createListVendorIntegrationsHandler } from './vendor-attestations';
import { createSubmitContestHandler } from './vendor-contests';
import {
  createRestoreIntegrationHandler,
  createRetireIntegrationHandler,
} from './vendor-integration-retire';
import { createListVendorNotificationsHandler } from './vendor-notifications';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// A owns SOURCE, B owns TARGET and CLAIMED I_MAIN. C owns an unrelated product.
const VENDOR_A = uuid(1);
const VENDOR_B = uuid(2);
const VENDOR_C = uuid(3);

const P_SOURCE = uuid(10);
const P_TARGET = uuid(11);
const P_FOREIGN = uuid(12);
const P_CONNECTOR = uuid(13);

const I_MAIN = uuid(20); // claimed by B
const I_UNCLAIMED = uuid(21); // B on file, not claimed
const I_POWERED = uuid(22); // claimed by B, connector-powered
const CONTEST = uuid(30);
const WORKFLOW = uuid(31);

const CLAIMED_AT = '2026-09-01T00:00:00.000Z';

const seat = (n: number, vendorId: string): AuthzVariables['auth'] => ({
  userId: uuid(100 + n),
  email: `seat${n}@example.test`,
  role: 'vendor_admin',
  vendorId,
  entitlementTier: 'unclaimed',
  entitlement: null,
});
const AUTH_A = seat(1, VENDOR_A);
const AUTH_B = seat(2, VENDOR_B);
const AUTH_C = seat(3, VENDOR_C);

let t: TestDb;
/** Spread over `TEST_ENV` in `call()`; the re-crawl plan gate sets it (AECI-1186). */
let callEnv: Partial<Env> = {};

beforeEach(async () => {
  callEnv = {};
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR_A, slug: 'autodesk', companyName: 'Autodesk' },
    { id: VENDOR_B, slug: 'bentley', companyName: 'Bentley' },
    { id: VENDOR_C, slug: 'graphisoft', companyName: 'Graphisoft' },
  ]);
  await t.db.insert(products).values([
    { id: P_SOURCE, slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
    { id: P_TARGET, slug: 'microstation', name: 'MicroStation', promotionStatus: 'promoted' },
    { id: P_FOREIGN, slug: 'archicad', name: 'ArchiCAD' },
    { id: P_CONNECTOR, slug: 'bentley-connect', name: 'Bentley Connect', productRole: 'connector' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_SOURCE, vendorId: VENDOR_A, isPrimary: true },
    { productId: P_TARGET, vendorId: VENDOR_B, isPrimary: true },
    { productId: P_FOREIGN, vendorId: VENDOR_C, isPrimary: true },
    { productId: P_CONNECTOR, vendorId: VENDOR_B, isPrimary: true },
  ]);
  await t.db.insert(integrations).values([
    {
      id: I_MAIN,
      name: 'Revit for MicroStation',
      sourceProductId: P_SOURCE,
      targetProductId: P_TARGET,
      mechanismKind: 'native',
      builtByVendorId: VENDOR_B,
      claimedAt: CLAIMED_AT,
      maintainedBy: 'vendor',
      lastReviewedAt: CLAIMED_AT,
      updatedAt: CLAIMED_AT,
    },
    {
      id: I_UNCLAIMED,
      sourceProductId: P_SOURCE,
      targetProductId: P_TARGET,
      builtByVendorId: VENDOR_B,
    },
    {
      id: I_POWERED,
      sourceProductId: P_SOURCE,
      targetProductId: P_CONNECTOR,
      mechanismKind: 'iPaaS',
      poweredByProductId: P_CONNECTOR,
      builtByVendorId: VENDOR_B,
      claimedAt: CLAIMED_AT,
    },
  ]);
  await t.db.insert(profiles).values(
    [AUTH_A, AUTH_B, AUTH_C].map((auth) => ({
      id: auth.userId,
      role: 'vendor_admin',
      vendorId: auth.vendorId,
    })),
  );
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth']) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post('/api/vendor/integrations/:id/retire', createRetireIntegrationHandler(t.factory));
  a.post('/api/vendor/integrations/:id/restore', createRestoreIntegrationHandler(t.factory));
  a.post('/api/vendor/integrations/:id/contests', createSubmitContestHandler(t.factory));
  a.get('/api/vendor/notifications', createListVendorNotificationsHandler(t.factory));
  a.get('/api/vendor/integrations', createListVendorIntegrationsHandler(t.factory));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function call(
  auth: AuthzVariables['auth'],
  path: string,
  method: 'GET' | 'POST' = 'POST',
  body?: unknown,
): Promise<{ status: number; body: JsonBody; send: ReturnType<typeof vi.fn> }> {
  const send = vi.fn().mockResolvedValue(undefined);
  const env: Env = {
    ...TEST_ENV,
    ...callEnv,
    CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  const execCtx = fakeExecutionContext();
  const init: RequestInit = body
    ? { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
    : { method };
  const res = await app(auth).request(path, init, env, execCtx);
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return { status: res.status, body: (await res.json()) as JsonBody, send };
}

const retire = (auth: AuthzVariables['auth'], id: string) =>
  call(auth, `/api/vendor/integrations/${id}/retire`);
const restore = (auth: AuthzVariables['auth'], id: string) =>
  call(auth, `/api/vendor/integrations/${id}/restore`);

const row = async (id: string) =>
  (await t.db.query.integrations.findFirst({ where: eq(integrations.id, id) }))!;
const auditsFor = (action: string) =>
  t.db.select().from(auditLog).where(eq(auditLog.action, action));

async function seedOpenContest(): Promise<void> {
  await t.db.insert(workflowInstances).values({
    id: WORKFLOW,
    workflowType: 'correction_request',
    entityId: CONTEST,
    currentState: 'open',
    initiatedBy: AUTH_A.userId,
  });
  await t.db.insert(integrationFieldChallenges).values({
    id: CONTEST,
    integrationId: I_MAIN,
    field: 'name',
    currentValue: 'Revit for MicroStation',
    proposedValue: 'Revit Link',
    reason: 'The name on record is out of date.',
    submitterVendorId: VENDOR_A,
    submittedBy: AUTH_A.userId,
    routedTo: 'owner',
    ownerVendorId: VENDOR_B,
    workflowId: WORKFLOW,
  });
}

describe('POST /api/vendor/integrations/:id/retire — the owner retires', () => {
  it('stamps retired_at and updated_at, keeps the row, and answers the documented shape', async () => {
    const res = await retire(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);
    expect(() => RetireIntegrationResponseSchema.parse(res.body)).not.toThrow();
    const after = await row(I_MAIN);
    expect(after.retiredAt).toBe(res.body.integration.retired_at);
    // `updated_at` moves: that is what puts the row in the Algolia window and moves
    // the freshness cursor.
    expect(after.updatedAt).toBe(res.body.integration.updated_at);
    expect(after.updatedAt > CLAIMED_AT).toBe(true);
    // Retire is not retract: ownership and content are untouched.
    expect(after.claimedAt).toBe(CLAIMED_AT);
    expect(after.name).toBe('Revit for MicroStation');
    expect(after.lastReviewedAt).toBe(CLAIMED_AT);
    expect(res.body.withdrawn_contest_ids).toEqual([]);
  });

  it('writes the audit row and tells the other endpoint vendor, in the same batch', async () => {
    await retire(AUTH_B, I_MAIN);
    const [audit] = await auditsFor(INTEGRATION_RETIRED_ACTION);
    expect(audit).toMatchObject({ actorId: AUTH_B.userId, entityId: I_MAIN });
    expect(audit!.beforeState).toEqual({ retired_at: null, retired_by: null });
    expect(audit!.afterState).toMatchObject({ retired_by: 'owner' });
    expect((await row(I_MAIN)).retiredBy).toBe('owner');

    const notices = await auditsFor(NOTIFICATION_SENT_ACTION);
    expect(notices.map((n) => (n.metadata as { vendorId: string }).vendorId)).toEqual([VENDOR_A]);
    expect(notices[0]!.metadata).toMatchObject({ kind: 'integration_retire', event: 'retired' });

    const feed = await call(AUTH_A, '/api/vendor/notifications', 'GET');
    expect(() => ListVendorNotificationsResponseSchema.parse(feed.body)).not.toThrow();
    expect(feed.body.notifications[0]).toMatchObject({
      kind: 'integration_retire',
      event: 'retired',
      integration_id: I_MAIN,
      owner_name: 'Bentley',
      pair_path: '/products/microstation/integrations/revit',
    });
  });

  it('recomputes both endpoints and purges every surface that counted the row', async () => {
    await t.db.update(products).set({ integrationCount: 5 });
    const res = await retire(AUTH_B, I_MAIN);
    // Only the unclaimed row is live between the two endpoints now.
    expect(
      (await t.db.query.products.findFirst({ where: eq(products.id, P_SOURCE) }))!.integrationCount,
    ).toBe(2);
    expect(
      (await t.db.query.products.findFirst({ where: eq(products.id, P_TARGET) }))!.integrationCount,
    ).toBe(1);
    const tags = res.send.mock.calls.flatMap((c) => (c[0] as { tags: string[] }).tags);
    expect(tags.sort()).toEqual(
      [
        'pair:microstation__revit',
        'product:microstation',
        'product:revit',
        'vendor:bentley',
        'index:products',
        'taxonomy',
      ].sort(),
    );
  });

  it('closes open contests as withdrawn in the same batch, and restore does not reopen them', async () => {
    await seedOpenContest();
    const res = await retire(AUTH_B, I_MAIN);
    expect(res.body.withdrawn_contest_ids).toEqual([CONTEST]);

    const contest = await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, CONTEST),
    });
    expect(contest!.status).toBe('withdrawn');
    const instance = await t.db.query.workflowInstances.findFirst({
      where: eq(workflowInstances.id, WORKFLOW),
    });
    expect(instance).toMatchObject({ currentState: 'withdrawn', finalOutcome: 'cancelled' });
    const [transition] = await t.db.select().from(workflowTransitions);
    expect(transition).toMatchObject({
      toState: 'withdrawn',
      reason: RETIRE_CLOSED_CONTEST_REASON,
    });
    expect(await auditsFor('integration.contest.withdrawn')).toHaveLength(1);

    // The submitter is told why, in the same batch: a contest row, `closed_by_retire`.
    const notices = await auditsFor(NOTIFICATION_SENT_ACTION);
    const toSubmitter = notices.filter((n) => (n.metadata as { kind: string }).kind === 'contest');
    expect(toSubmitter).toHaveLength(1);
    expect(toSubmitter[0]).toMatchObject({ entityId: CONTEST, actorId: AUTH_B.userId });
    expect(toSubmitter[0]!.metadata).toMatchObject({
      vendorId: VENDOR_A,
      contestId: CONTEST,
      event: 'closed_by_retire',
      field: 'name',
    });
    const feed = await call(AUTH_A, '/api/vendor/notifications', 'GET');
    expect(() => ListVendorNotificationsResponseSchema.parse(feed.body)).not.toThrow();
    expect(feed.body.notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'contest',
          event: 'closed_by_retire',
          contest_id: CONTEST,
          integration_id: I_MAIN,
          pair_path: '/products/microstation/integrations/revit',
        }),
        expect.objectContaining({ kind: 'integration_retire', event: 'retired' }),
      ]),
    );
    // The owner, who retired it, is not told about its own act.
    const ownerFeed = await call(AUTH_B, '/api/vendor/notifications', 'GET');
    expect(ownerFeed.body.notifications).toEqual([]);

    await restore(AUTH_B, I_MAIN);
    const after = await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, CONTEST),
    });
    expect(after!.status).toBe('withdrawn');
  });

  it('refuses a second retire with 409 INTEGRATION_RETIRED and writes nothing', async () => {
    await retire(AUTH_B, I_MAIN);
    const again = await retire(AUTH_B, I_MAIN);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INTEGRATION_RETIRED');
    expect(await auditsFor(INTEGRATION_RETIRED_ACTION)).toHaveLength(1);
  });

  it('answers the other endpoint vendor 403, a stranger 404, and an unknown id 404', async () => {
    const other = await retire(AUTH_A, I_MAIN);
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('INTEGRATION_NOT_OWNER');
    expect((await retire(AUTH_C, I_MAIN)).status).toBe(404);
    expect((await retire(AUTH_B, uuid(99))).status).toBe(404);
    expect((await row(I_MAIN)).retiredAt).toBeNull();
  });

  it('refuses the owner of an unclaimed row with 409 INTEGRATION_NOT_CLAIMED', async () => {
    const res = await retire(AUTH_B, I_UNCLAIMED);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_NOT_CLAIMED');
  });

  it('lets a Free-plan owner retire and restore a connector-powered row (AECI-1663)', async () => {
    // Ruling 14: this seat holds no license, and a seat is the whole gate.
    // `vendor-integration-retire-connector.spec.ts` covers the rest.
    // A non-owner still gets the ownership answer.
    expect((await retire(AUTH_A, I_POWERED)).body.error.code).toBe('INTEGRATION_NOT_OWNER');
    const res = await retire(AUTH_B, I_POWERED);
    expect(res.status).toBe(200);
    expect((await row(I_POWERED)).retiredAt).not.toBeNull();
    expect(await auditsFor(INTEGRATION_RETIRED_ACTION)).toHaveLength(1);
    expect((await restore(AUTH_B, I_POWERED)).status).toBe(200);
    expect((await row(I_POWERED)).retiredAt).toBeNull();
    expect(await auditsFor(INTEGRATION_RESTORED_ACTION)).toHaveLength(1);
  });

  it('refuses a new contest on a retired row with 409 INTEGRATION_RETIRED', async () => {
    await retire(AUTH_B, I_MAIN);
    const res = await call(AUTH_A, `/api/vendor/integrations/${I_MAIN}/contests`, 'POST', {
      field: 'name',
      proposed_value: 'Revit Link',
      reason: 'The name on record is out of date.',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_RETIRED');
  });
});

describe('GET /api/vendor/integrations — a retired row stays listed (ruled 2026-09-22)', () => {
  it('lists it for the owner AND the other endpoint vendor, marked retired', async () => {
    await retire(AUTH_B, I_MAIN);
    for (const auth of [AUTH_A, AUTH_B]) {
      const { body } = await call(auth, '/api/vendor/integrations', 'GET');
      const entry = body.integrations.find((i: JsonBody) => i.id === I_MAIN);
      expect(entry, String(auth.vendorId)).toMatchObject({ claimed_at: CLAIMED_AT });
      expect(entry.retired_at).not.toBeNull();
      expect(entry.is_owner).toBe(auth === AUTH_B);
    }
  });
});

describe('retire and restore re-index every endpoint vendor (AECI-1897)', () => {
  // The vendor count is reach, so a retire moves the count of both endpoints'
  // vendors, not only the owner's.
  for (const mode of ['retire', 'restore'] as const) {
    it(`a ${mode} names both endpoint products for their vendors`, async () => {
      if (mode === 'restore') await retire(AUTH_B, I_MAIN);
      vi.mocked(syncIndexTargets).mockClear();
      resetAlgoliaWriteGuardWarning();
      callEnv = { ENV: 'staging', ALGOLIA_APP_ID: 'TESTAPP', ALGOLIA_ADMIN_KEY: 'test-admin-key' };
      const res = await call(AUTH_B, `/api/vendor/integrations/${I_MAIN}/${mode}`);
      expect(res.status).toBe(200);
      const targets = vi.mocked(syncIndexTargets).mock.calls[0]![4] as IndexTargetIds;
      expect(targets.vendors).toEqual([VENDOR_B]);
      expect([...(targets.vendorsOfProducts ?? [])].sort()).toEqual([P_SOURCE, P_TARGET].sort());
    });
  }
});

describe('POST /api/vendor/integrations/:id/restore — the owner restores', () => {
  it('clears retired_at, bumps updated_at, audits and notifies', async () => {
    const retired = await retire(AUTH_B, I_MAIN);
    const res = await restore(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);
    expect(res.body.integration.retired_at).toBeNull();
    const after = await row(I_MAIN);
    expect(after.retiredAt).toBeNull();
    expect(after.updatedAt >= retired.body.integration.updated_at).toBe(true);
    const [audit] = await auditsFor(INTEGRATION_RESTORED_ACTION);
    expect(audit!.afterState).toEqual({ retired_at: null, retired_by: null });
    expect(res.body.integration.retired_by).toBeNull();
    expect(after.retiredBy).toBeNull();
    const notices = await auditsFor(NOTIFICATION_SENT_ACTION);
    expect(notices.map((n) => (n.metadata as { event: string }).event).sort()).toEqual([
      'restored',
      'retired',
    ]);
  });

  it('refuses a live row with 409 INTEGRATION_NOT_RETIRED and writes nothing', async () => {
    const res = await restore(AUTH_B, I_MAIN);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_NOT_RETIRED');
    expect(await auditsFor(INTEGRATION_RESTORED_ACTION)).toHaveLength(0);
  });

  it('is owner only', async () => {
    await retire(AUTH_B, I_MAIN);
    expect((await restore(AUTH_A, I_MAIN)).body.error.code).toBe('INTEGRATION_NOT_OWNER');
    expect((await row(I_MAIN)).retiredAt).not.toBeNull();
  });

  // AECI-1046: only an admin restores an admin retire.
  it('refuses an AECi retire with 403 INTEGRATION_RETIRED_BY_AECI and writes nothing', async () => {
    await t.run(
      `UPDATE integrations SET retired_at = ?, retired_by = 'aeci' WHERE id = ?`,
      '2026-09-22T00:00:00.000Z',
      I_MAIN,
    );
    const res = await restore(AUTH_B, I_MAIN);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INTEGRATION_RETIRED_BY_AECI');
    expect((await row(I_MAIN)).retiredBy).toBe('aeci');
    expect(await auditsFor(INTEGRATION_RESTORED_ACTION)).toHaveLength(0);
  });

  it('restores a pre-0046 retire (retired_by NULL), which was the owner', async () => {
    await t.run(
      `UPDATE integrations SET retired_at = ?, retired_by = NULL WHERE id = ?`,
      '2026-09-22T00:00:00.000Z',
      I_MAIN,
    );
    const res = await restore(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);
    expect((await row(I_MAIN)).retiredAt).toBeNull();
  });

  it('lists an AECi retire to the owner with retired_by = aeci', async () => {
    await t.run(
      `UPDATE integrations SET retired_at = ?, retired_by = 'aeci' WHERE id = ?`,
      '2026-09-22T00:00:00.000Z',
      I_MAIN,
    );
    const list = await call(AUTH_B, '/api/vendor/integrations', 'GET');
    const entry = (list.body.integrations as { id: string; retired_by: string | null }[]).find(
      (i) => i.id === I_MAIN,
    );
    expect(entry?.retired_by).toBe('aeci');
  });
});

// ─── Races: every sentinel in the batch, exercised ───────────────────────────

/**
 * A handler whose FIRST `db.batch` runs `interleave` just before the real batch, so
 * the pre-check saw one state and the batch meets another.
 */
function racingApp(
  auth: AuthzVariables['auth'],
  interleave: () => void | Promise<void>,
): Hono<{ Bindings: Env; Variables: AuthzVariables }> {
  const factory = racingFactory(t.factory, async (attempt) => {
    if (attempt === 1) await interleave();
  });
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post('/api/vendor/integrations/:id/retire', createRetireIntegrationHandler(factory));
  a.post('/api/vendor/integrations/:id/contests', createSubmitContestHandler(factory));
  return a;
}

async function send(
  a: Hono<{ Bindings: Env; Variables: AuthzVariables }>,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: JsonBody }> {
  const init: RequestInit = body
    ? {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }
    : { method: 'POST' };
  const res = await a.request(path, init, TEST_ENV, fakeExecutionContext());
  return { status: res.status, body: (await res.json()) as JsonBody };
}

describe('retire and contest races (AECI-1010)', () => {
  const countOf = async (id: string) =>
    (await t.db.query.products.findFirst({ where: eq(products.id, id) }))!.integrationCount;

  it('retireRaceSentinel: a concurrent retire aborts the batch and writes nothing', async () => {
    await t.db.update(products).set({ integrationCount: 5 });
    const a = racingApp(AUTH_B, async () => {
      await t.run(
        `UPDATE integrations SET retired_at = ? WHERE id = ?`,
        '2026-09-21T00:00:00.000Z',
        I_MAIN,
      );
    });
    const res = await send(a, `/api/vendor/integrations/${I_MAIN}/retire`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_RETIRED');
    expect(await auditsFor(INTEGRATION_RETIRED_ACTION)).toHaveLength(0);
    expect(await auditsFor(NOTIFICATION_SENT_ACTION)).toHaveLength(0);
    // The in-batch count recompute rolled back with everything else.
    expect(await countOf(P_SOURCE)).toBe(5);
  });

  it('noOpenContestsSentinel: a contest filed mid-retire aborts it as changed-while-saving', async () => {
    await t.db.update(products).set({ integrationCount: 5 });
    const a = racingApp(AUTH_B, seedOpenContest);
    const res = await send(a, `/api/vendor/integrations/${I_MAIN}/retire`);
    // The row is still live and still claimed, so no refusal applies: the answer is
    // "reload and try again", never "already retired".
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_CHANGED_WHILE_SAVING');
    expect((await row(I_MAIN)).retiredAt).toBeNull();
    const contest = await t.db.query.integrationFieldChallenges.findFirst({
      where: eq(integrationFieldChallenges.id, CONTEST),
    });
    expect(contest!.status).toBe('open');
    expect(await auditsFor(INTEGRATION_RETIRED_ACTION)).toHaveLength(0);
    expect(await countOf(P_SOURCE)).toBe(5);
  });

  it('integrationLiveSentinel: a retire landing mid-submit refuses the contest', async () => {
    const a = racingApp(AUTH_A, async () => {
      await t.run(
        `UPDATE integrations SET retired_at = ? WHERE id = ?`,
        '2026-09-21T00:00:00.000Z',
        I_MAIN,
      );
    });
    const res = await send(a, `/api/vendor/integrations/${I_MAIN}/contests`, {
      field: 'name',
      proposed_value: 'Revit Link',
      reason: 'The name on record is out of date.',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_RETIRED');
    expect(await t.db.select().from(integrationFieldChallenges)).toHaveLength(0);
    expect(await auditsFor('integration.contest.submitted')).toHaveLength(0);
  });
});

// AECI-1186: search-engine submission is a Managed-only benefit. A Free owner's
// retire still commits; it buffers nothing into either re-crawl queue. I_MAIN is
// not connector-powered, so a Free seat may retire it at all.
describe('re-crawl plan gate (AECI-1186)', () => {
  beforeEach(() => {
    callEnv = { INDEXNOW_KEY: 'test-key', PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
  });

  it("leaves no row in either queue after a Free owner's retire", async () => {
    const res = await retire(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);
    expect(await t.db.select().from(indexnowQueue)).toHaveLength(0);
    expect(await t.db.select().from(gscRecrawlQueue)).toHaveLength(0);
  });

  it("buffers an entitled owner's retire into both queues", async () => {
    const res = await retire(
      {
        ...AUTH_B,
        entitlementTier: 'verified',
        entitlement: { status: 'active', periodEnd: null },
        // Per product since the 2026-10-14 ruling: the named endpoint holds the license.
        licensedProductIds: [P_TARGET],
      },
      I_MAIN,
    );
    expect(res.status).toBe(200);
    expect((await t.db.select().from(indexnowQueue)).length).toBeGreaterThan(0);
    expect((await t.db.select().from(gscRecrawlQueue)).length).toBeGreaterThan(0);
    // AECI-1184: a cause per queued URL, naming the owner's own endpoint.
    await expectVendorCauses(t, VENDOR_B);
    // AECI-1376: read before the batch, so the retire row records the endpoint as Managed.
    expect(await productTiers('integration.retired')).toEqual(['verified']);
  });

  it('records the endpoint as Free on a Free owner retire (AECI-1376)', async () => {
    const res = await retire(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);
    expect(await productTiers('integration.retired')).toEqual(['none']);
  });
});

/** AECI-1376: the cause product's plan on the audit rows written for `action`. */
async function productTiers(action: string) {
  const rows = await t.db
    .select({ tier: auditLog.productTier })
    .from(auditLog)
    .where(eq(auditLog.action, action));
  return rows.map((r) => r.tier);
}

// ─── Private row threads (AECI-1536) ─────────────────────────────────────────

describe('retire closes private row threads (AECI-1536, §15.10)', () => {
  const DO = uuid(40);
  const CLAIM = uuid(41);
  const THREAD = uuid(42);

  async function seedThread() {
    await t.db.insert(taxonomyDataObjects).values({ id: DO, slug: 'rfis', name: 'RFIs' });
    await t.db
      .insert(claims)
      .values({ id: CLAIM, integrationId: I_MAIN, dataObjectId: DO, direction: 'a_to_b' });
    await t.db
      .insert(claimThreads)
      .values({ id: THREAD, claimId: CLAIM, vendorAId: VENDOR_A, vendorBId: VENDOR_B });
    await t.db.insert(claimThreadMessages).values({
      id: uuid(43),
      threadId: THREAD,
      authorVendorId: VENDOR_A,
      body: 'Is this right?',
    });
  }

  it('closes every open thread on the row retired, audits it, and restore reopens none', async () => {
    await seedThread();
    const res = await retire(AUTH_B, I_MAIN);
    expect(res.status).toBe(200);

    const [thread] = await t.db.select().from(claimThreads);
    expect(thread).toMatchObject({ claimId: CLAIM, closedReason: 'retired' });
    const rows = await auditsFor('thread.closed');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: AUTH_B.userId,
      entityType: 'claim_thread',
      entityId: THREAD,
      vendorId: VENDOR_B,
      afterState: { closedAt: thread!.closedAt, closedReason: 'retired' },
    });
    expect(JSON.stringify(rows[0])).not.toContain('Is this right?');

    expect((await restore(AUTH_B, I_MAIN)).status).toBe(200);
    const [after] = await t.db.select().from(claimThreads);
    expect(after).toMatchObject({ closedAt: thread!.closedAt, closedReason: 'retired' });
  });

  it('leaves an already-closed thread alone', async () => {
    await seedThread();
    await t.db
      .update(claimThreads)
      .set({ closedAt: CLAIMED_AT, closedReason: 'withdrawn' })
      .where(eq(claimThreads.id, THREAD));
    expect((await retire(AUTH_B, I_MAIN)).status).toBe(200);
    const [thread] = await t.db.select().from(claimThreads);
    expect(thread).toMatchObject({ closedAt: CLAIMED_AT, closedReason: 'withdrawn' });
    expect(await auditsFor('thread.closed')).toHaveLength(0);
  });

  it('a thread opened mid-retire aborts it as changed-while-saving', async () => {
    await t.db.insert(taxonomyDataObjects).values({ id: DO, slug: 'rfis', name: 'RFIs' });
    await t.db
      .insert(claims)
      .values({ id: CLAIM, integrationId: I_MAIN, dataObjectId: DO, direction: 'a_to_b' });
    const a = racingApp(AUTH_B, async () => {
      await t.run(
        `INSERT INTO claim_threads (id, claim_id, vendor_a_id, vendor_b_id, created_at) VALUES (?, ?, ?, ?, ?)`,
        THREAD,
        CLAIM,
        VENDOR_A,
        VENDOR_B,
        '2026-10-29T00:00:00.000Z',
      );
    });
    const res = await send(a, `/api/vendor/integrations/${I_MAIN}/retire`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_CHANGED_WHILE_SAVING');
    expect((await row(I_MAIN)).retiredAt).toBeNull();
    const [thread] = await t.db.select().from(claimThreads);
    expect(thread!.closedAt).toBeNull();
    expect(await auditsFor(INTEGRATION_RETIRED_ACTION)).toHaveLength(0);
  });
});
