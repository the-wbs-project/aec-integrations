/**
 * AECI-2634: the guarded contest and protest batches on real Postgres, through the
 * production client and the real route handlers (each built with its default `getDb`).
 *
 * Two kinds of check:
 *
 * - "Abort as today": a write lands between a handler's read and its batch, on another
 *   connection, and the batch's guard rolls the whole decision back. These mirror the
 *   unit specs' `racingFactory` cases (admin-contests.spec.ts,
 *   vendor-contest-protests.spec.ts), but the late write commits on its own connection.
 * - The transition guard family (`abortIfNoChange` after a guarded UPDATE), raced: two
 *   decisions read the contest as open, then batch at once on two connections. Exactly
 *   one wins, and the loser writes nothing.
 */

import { addContestDays } from '@aeci/shared';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withDbInvocation } from '../../db/client';
import {
  integrationFieldChallenges,
  integrations,
  productVendors,
  products,
  profiles,
  vendors,
  workflowInstances,
} from '../../db/schema';
import type { Env } from '../../env';
import { errorHandler } from '../../errors';
import type { AuthzVariables } from '../../lib/authz';
import { fakeExecutionContext } from '../../test/helpers';
import { createDecideContestProtestHandler } from '../../routes/admin-contest-protests';
import { createModerateContestHandler } from '../../routes/admin-contests';
import { createFileContestProtestHandler } from '../../routes/vendor-contest-protests';
import {
  createDecideContestHandler,
  createSubmitContestHandler,
} from '../../routes/vendor-contests';
import {
  clearStatements,
  connectionName,
  envFor,
  hookConnection,
  isBegin,
  race,
  resetDatabase,
  sqlQuery,
  withDb,
} from './harness';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VENDOR_A = uuid(1);
const VENDOR_B = uuid(2);
const P_SOURCE = uuid(10);
const P_TARGET = uuid(11);
const I_MAIN = uuid(20);
const SEAT_A = uuid(100);
const SEAT_B = uuid(101);
const ADMIN_ID = uuid(200);
const CONTEST = uuid(300);
const CONTEST_WF = uuid(301);

const LIVE_NAME = 'Revit for MicroStation';
const CREATED = '2026-08-01T00:00:00.000Z';
const DECIDED = '2026-08-10T00:00:00.000Z';
const CLAIMED_AT = '2026-07-01T00:00:00.000Z';
const ACCEPT = {
  decision: 'accept',
  note: 'The vendor showed the listing is wrong.',
  sourceUrl: 'https://vendor.example/listing-evidence',
};

const seat = (userId: string, vendorId: string | null, role = 'vendor_admin') =>
  ({
    userId,
    email: `${userId}@example.test`,
    role,
    vendorId,
    entitlementTier: 'unclaimed',
    entitlement: null,
  }) as AuthzVariables['auth'];
const AUTH_A = seat(SEAT_A, VENDOR_A);
const AUTH_B = seat(SEAT_B, VENDOR_B);
const ADMIN = seat(ADMIN_ID, null, 'admin');

let nowIso = '2026-08-11T00:00:00.000Z';
const clock = () => new Date(nowIso);
const fileIssue = vi.fn();

/** The production handlers, each with its default `getDb` factory. */
function app(auth: AuthzVariables['auth']) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post(
    '/api/vendor/integrations/:id/contests',
    createSubmitContestHandler(undefined, () => false),
  );
  a.patch('/api/admin/contests/:id', createModerateContestHandler(undefined, fileIssue));
  a.post('/api/vendor/contests/:id/protest', createFileContestProtestHandler(undefined, clock));
  a.post('/api/vendor/contests/:id/decision', createDecideContestHandler());
  a.patch('/api/admin/contests/:id/protest', createDecideContestProtestHandler(undefined, clock));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

/** One request as one invocation, the way the Worker's fetch runs it. */
async function call(
  env: Env,
  auth: AuthzVariables['auth'],
  method: 'POST' | 'PATCH',
  path: string,
  body: unknown,
): Promise<{ status: number; body: JsonBody }> {
  const execCtx = fakeExecutionContext();
  const res = await withDbInvocation(execCtx, async (ctx) =>
    app(auth).request(
      path,
      { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
      env,
      ctx,
    ),
  );
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return { status: res.status, body: (await res.json()) as JsonBody };
}

/** A connection whose first BEGIN first runs `late` on ANOTHER connection, and waits
 *  for it to commit: a write that lands between the handler's read and its batch. */
function lateWriteBeforeBatch(late: () => Promise<unknown>): Env {
  const name = connectionName('late');
  // Fires once, then removes itself.
  const unhook = hookConnection(name, {
    before: async (text) => {
      if (!isBegin(text)) return;
      unhook();
      await late();
    },
  });
  return envFor(name);
}

const contestRow = async () =>
  (
    await sqlQuery<Record<string, unknown>>(
      'SELECT status, protest_status FROM integration_field_challenges WHERE id = $1',
      [CONTEST],
    )
  )[0]!;
const auditActions = async () =>
  (await sqlQuery<{ action: string }>('SELECT action FROM audit_log')).map((r) => r.action);

beforeEach(async () => {
  nowIso = '2026-08-11T00:00:00.000Z';
  fileIssue.mockReset().mockResolvedValue({ status: 'created', issueId: 'x', issueUrl: 'y' });
  await resetDatabase();
  clearStatements();
  await withDb(async (db) => {
    await db.insert(vendors).values([
      { id: VENDOR_A, slug: 'autodesk', companyName: 'Autodesk' },
      { id: VENDOR_B, slug: 'bentley', companyName: 'Bentley' },
    ]);
    await db.insert(products).values([
      { id: P_SOURCE, slug: 'revit', name: 'Revit' },
      { id: P_TARGET, slug: 'microstation', name: 'MicroStation' },
    ]);
    await db.insert(productVendors).values([
      { productId: P_SOURCE, vendorId: VENDOR_A, isPrimary: true },
      { productId: P_TARGET, vendorId: VENDOR_B, isPrimary: true },
    ]);
    await db.insert(profiles).values([
      { id: SEAT_A, role: 'vendor_admin', vendorId: VENDOR_A },
      { id: SEAT_B, role: 'vendor_admin', vendorId: VENDOR_B },
      { id: ADMIN_ID, role: 'admin' },
    ]);
  });
});

async function seedIntegration(claimed: boolean): Promise<void> {
  await withDb((db) =>
    db.insert(integrations).values({
      id: I_MAIN,
      name: LIVE_NAME,
      sourceProductId: P_SOURCE,
      targetProductId: P_TARGET,
      direction: 'a_to_b',
      builtByVendorId: VENDOR_B,
      claimedAt: claimed ? CLAIMED_AT : null,
      updatedAt: CLAIMED_AT,
    }),
  );
}

/** A contest filed through the real submit handler. Unclaimed, so AECi decides it. */
async function fileContest(): Promise<string> {
  const res = await call(envFor(), AUTH_A, 'POST', `/api/vendor/integrations/${I_MAIN}/contests`, {
    field: 'name',
    proposed_value: 'Revit Link',
    reason: 'Per the vendor listing.',
  });
  expect(res.status).toBe(201);
  return res.body.contest.id as string;
}

/** An owner-routed contest by A on B's claimed integration (the protest fixture). */
async function seedOwnerContest(status: 'open' | 'declined'): Promise<void> {
  const decided = status === 'declined';
  await withDb(async (db) => {
    await db.insert(workflowInstances).values({
      id: CONTEST_WF,
      workflowType: 'correction_request',
      entityId: CONTEST,
      currentState: status,
    });
    await db.insert(integrationFieldChallenges).values({
      id: CONTEST,
      integrationId: I_MAIN,
      field: 'name',
      currentValue: LIVE_NAME,
      proposedValue: 'Revit Connector for MicroStation',
      reason: 'The listing calls it that.',
      submitterVendorId: VENDOR_A,
      submittedBy: SEAT_A,
      routedTo: 'owner',
      ownerVendorId: VENDOR_B,
      status,
      decisionNote: decided ? 'We prefer the short name.' : null,
      decidedBy: decided ? SEAT_B : null,
      decidedAt: decided ? DECIDED : null,
      workflowId: CONTEST_WF,
      createdAt: CREATED,
      updatedAt: decided ? DECIDED : CREATED,
    });
  });
}

const PROTEST = {
  reason: 'The product page and the listing both use the longer name.',
  evidence_urls: ['https://example.test/a'],
};

// ─── Abort as today ──────────────────────────────────────────────────────────

describe('the guarded contest batch aborts as it does today', () => {
  beforeEach(() => seedIntegration(false));

  it('an AECi accept loses to a claim that lands between its read and its batch', async () => {
    const id = await fileContest();
    const env = lateWriteBeforeBatch(() =>
      sqlQuery('UPDATE integrations SET claimed_at = $1 WHERE id = $2', [CLAIMED_AT, I_MAIN]),
    );
    const res = await call(env, ADMIN, 'PATCH', `/api/admin/contests/${id}`, ACCEPT);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONTEST_INTEGRATION_CHANGED');
    const [row] = await sqlQuery<{ status: string }>(
      'SELECT status FROM integration_field_challenges WHERE id = $1',
      [id],
    );
    expect(row!.status).toBe('open');
    expect(await auditActions()).not.toContain('integration.contest.accepted');
    expect(fileIssue).not.toHaveBeenCalled();
  });

  it('an AECi accept on a claimed row loses to an owner edit between its read and its batch', async () => {
    const id = await fileContest();
    await sqlQuery('UPDATE integrations SET claimed_at = $1 WHERE id = $2', [CLAIMED_AT, I_MAIN]);
    const env = lateWriteBeforeBatch(() =>
      sqlQuery(`UPDATE integrations SET name = 'Late owner edit' WHERE id = $1`, [I_MAIN]),
    );
    const res = await call(env, ADMIN, 'PATCH', `/api/admin/contests/${id}`, ACCEPT);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONTEST_VALUE_STALE');
    const [integration] = await sqlQuery<{ name: string }>(
      'SELECT name FROM integrations WHERE id = $1',
      [I_MAIN],
    );
    expect(integration!.name).toBe('Late owner edit');
    expect(await auditActions()).not.toContain('integration.contest.accepted');
  });
});

describe('the guarded protest batch aborts as it does today', () => {
  beforeEach(() => seedIntegration(true));

  it('a protest loses to an owner edit between its read and its batch, and writes nothing', async () => {
    await seedOwnerContest('declined');
    const env = lateWriteBeforeBatch(() =>
      sqlQuery(`UPDATE integrations SET name = 'Moved' WHERE id = $1`, [I_MAIN]),
    );
    const res = await call(env, AUTH_A, 'POST', `/api/vendor/contests/${CONTEST}/protest`, PROTEST);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONTEST_VALUE_STALE');
    expect((await contestRow()).protest_status).toBeNull();
    expect(await auditActions()).toEqual([]);
  });

  it('a protest loses to a reassignment between its read and its batch', async () => {
    await seedOwnerContest('declined');
    const env = lateWriteBeforeBatch(() =>
      sqlQuery('UPDATE integrations SET claimed_at = NULL WHERE id = $1', [I_MAIN]),
    );
    const res = await call(env, AUTH_A, 'POST', `/api/vendor/contests/${CONTEST}/protest`, PROTEST);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONTEST_INTEGRATION_CHANGED');
    expect((await contestRow()).protest_status).toBeNull();
    expect(await auditActions()).toEqual([]);
  });

  it('a silence protest loses cleanly to the owner deciding first', async () => {
    await seedOwnerContest('open');
    nowIso = addContestDays(CREATED, 30);
    const env = lateWriteBeforeBatch(() =>
      sqlQuery(`UPDATE integration_field_challenges SET status = 'accepted' WHERE id = $1`, [
        CONTEST,
      ]),
    );
    const res = await call(env, AUTH_A, 'POST', `/api/vendor/contests/${CONTEST}/protest`, PROTEST);
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe('contest_changed');
    expect((await contestRow()).protest_status).toBeNull();
    expect(await auditActions()).toEqual([]);
  });
});

// ─── The transition guard family, raced ──────────────────────────────────────

describe('transition guards (abortIfNoChange after a guarded UPDATE), raced on two connections', () => {
  it('two AECi decisions on one open contest: one wins, the other writes nothing', async () => {
    await seedIntegration(false);
    const id = await fileContest();
    const result = await race(
      (env) => call(env, ADMIN, 'PATCH', `/api/admin/contests/${id}`, ACCEPT),
      (env) => call(env, ADMIN, 'PATCH', `/api/admin/contests/${id}`, { decision: 'decline' }),
      // Both handlers have read the contest as open before either batch begins.
      { pauseBefore: isBegin },
    );
    expect(result.barrierMet).toBe(true);
    const responses = [result.a, result.b].map((r) => {
      if (r.status !== 'fulfilled') throw r.reason;
      return r.value;
    });
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    const loser = responses.find((r) => r.status === 409)!;
    expect(loser.body.error.code).toBe('CONTEST_NOT_OPEN');
    const winner = responses.find((r) => r.status === 200)!;
    const [row] = await sqlQuery<{ status: string }>(
      'SELECT status FROM integration_field_challenges WHERE id = $1',
      [id],
    );
    expect(row!.status).toBe(winner.body.status);
    const decisions = (await auditActions()).filter((a) =>
      /^integration\.contest\.(accepted|declined)$/.test(a),
    );
    expect(decisions).toEqual([`integration.contest.${winner.body.status}`]);
  });

  it('an owner decision and a silence protest on one open contest: one wins', async () => {
    await seedIntegration(true);
    await seedOwnerContest('open');
    nowIso = addContestDays(CREATED, 30);
    const result = await race(
      (env) =>
        call(env, AUTH_B, 'POST', `/api/vendor/contests/${CONTEST}/decision`, {
          decision: 'accept',
        }),
      (env) => call(env, AUTH_A, 'POST', `/api/vendor/contests/${CONTEST}/protest`, PROTEST),
      { pauseBefore: isBegin },
    );
    expect(result.barrierMet).toBe(true);
    const [decide, protest] = [result.a, result.b].map((r) => {
      if (r.status !== 'fulfilled') throw r.reason;
      return r.value;
    });
    expect([decide!.status, protest!.status].sort()).toEqual([200, 409]);
    const row = await contestRow();
    if (decide!.status === 200) {
      expect(row.status).toBe('accepted');
      expect(row.protest_status).toBeNull();
    } else {
      expect(row.protest_status).toBe('open');
      expect(decide!.body.error.code).toBe('CONTEST_NOT_OPEN');
    }
  });

  it('two AECi protest decisions on one open protest: one wins', async () => {
    await seedIntegration(true);
    await seedOwnerContest('declined');
    const filed = await call(
      envFor(),
      AUTH_A,
      'POST',
      `/api/vendor/contests/${CONTEST}/protest`,
      PROTEST,
    );
    expect(filed.status).toBe(200);
    const result = await race(
      (env) =>
        call(env, ADMIN, 'PATCH', `/api/admin/contests/${CONTEST}/protest`, {
          decision: 'uphold',
          note: 'The longer name is right.',
        }),
      (env) =>
        call(env, ADMIN, 'PATCH', `/api/admin/contests/${CONTEST}/protest`, {
          decision: 'reject',
          note: 'The owner is right.',
        }),
      { pauseBefore: isBegin },
    );
    expect(result.barrierMet).toBe(true);
    const responses = [result.a, result.b].map((r) => {
      if (r.status !== 'fulfilled') throw r.reason;
      return r.value;
    });
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(responses.find((r) => r.status === 409)!.body.error.code).toBe('PROTEST_NOT_OPEN');
    const winner = responses.find((r) => r.status === 200)!;
    expect((await contestRow()).protest_status).toBe(winner.body.protest.status);
    const decisions = (await auditActions()).filter((a) =>
      /^integration\.contest\.protest_(upheld|rejected)$/.test(a),
    );
    expect(decisions).toHaveLength(1);
  });
});
