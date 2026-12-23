/**
 * Inbound Linear webhook (AECI-212 / Phase 6.5) on the Drizzle/D1 path (ADR 0016 /
 * AECI-253), against the in-memory D1 harness. Seeds a real workflow instance +
 * vendor request and asserts the real status update / instance mirror / transition
 * / audit rows the atomic `db.batch` writes (or the absence of any write on a
 * no-op / rejected request).
 */

import { createHmac } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditLog, vendorRequests, workflowInstances, workflowTransitions } from '../db/schema';
import type { Env } from '../env';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { stubPosthogIntake } from '../test/posthog-intake';
import {
  createLinearWebhookHandler,
  LINEAR_WEBHOOK_MAX_BYTES,
  LINEAR_WEBHOOK_MAX_SKEW_MS,
} from './webhooks';

const SECRET = 'whsec_test_linear_signing_secret';
const ISSUE_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const WORKFLOW_ID = '33333333-3333-4333-8333-333333333333';

const env: Env = { ...TEST_ENV, LINEAR_WEBHOOK_SIGNING_SECRET: SECRET };
const envNoSecret: Env = { ...TEST_ENV };

type Rec = Record<string, unknown>;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

/** Seed the workflow instance + its vendor request the webhook resolves. */
async function seed(
  opts: {
    workflowType?: string;
    kind?: 'claim' | 'correction';
    linearIssueId?: string | null;
    currentState?: string;
    requestStatus?: string;
    omitRequest?: boolean;
  } = {},
) {
  if (!opts.omitRequest) {
    await t.db.insert(vendorRequests).values({
      id: REQUEST_ID,
      kind: opts.kind ?? 'claim',
      targetType: 'vendor',
      targetId: 'tgt-1',
      submitterEmail: 'submitter@vendor.com',
      body: 'A seeded vendor request.',
      status: opts.requestStatus ?? 'open',
    });
  }
  await t.db.insert(workflowInstances).values({
    id: WORKFLOW_ID,
    workflowType: opts.workflowType ?? 'vendor_claim',
    entityId: REQUEST_ID,
    currentState: opts.currentState ?? 'open',
    linearIssueId: opts.linearIssueId === undefined ? ISSUE_ID : opts.linearIssueId,
  });
}

/** A correction: the webhook keeps the full state mapping for these, including a
 *  terminal status and a reopen. Claims are narrower since AECI-1421. */
const seedCorrection = (opts: Parameters<typeof seed>[0] = {}) =>
  seed({ kind: 'correction', workflowType: 'correction_request', ...opts });

const app = () =>
  buildAppWithHandler({
    method: 'post',
    path: '/api/webhooks/linear',
    handler: createLinearWebhookHandler(t.factory),
  });

function sign(raw: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

interface PayloadOpts {
  id?: string;
  action?: 'create' | 'update' | 'remove';
  type?: string;
  stateType?: string;
  stateName?: string;
  omitState?: boolean;
  webhookTimestamp?: number;
}

function issuePayload(opts: PayloadOpts = {}): Rec {
  const data: Rec = { id: opts.id ?? ISSUE_ID, title: 'Claim: Acme' };
  if (!opts.omitState) {
    data.state = {
      id: 'state-1',
      name: opts.stateName ?? 'Done',
      type: opts.stateType ?? 'completed',
    };
  }
  return {
    action: opts.action ?? 'update',
    type: opts.type ?? 'Issue',
    data,
    url: 'https://linear.app/acme/issue/AECI-1',
    createdAt: '2026-06-12T00:00:00.000Z',
    organizationId: 'org-1',
    webhookTimestamp: opts.webhookTimestamp ?? Date.now(),
  };
}

function webhookInit(raw: string, signature?: string): RequestInit {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (signature !== undefined) headers['Linear-Signature'] = signature;
  return { method: 'POST', headers, body: raw };
}

/** POST a payload signed with `SECRET` and return the Response. */
function post(body: Rec, opts: { environment?: Env; signature?: string } = {}) {
  const raw = JSON.stringify(body);
  return app().request(
    '/api/webhooks/linear',
    webhookInit(raw, opts.signature ?? sign(raw)),
    opts.environment ?? env,
    fakeExecutionContext(),
  );
}

const allAudits = () => t.db.select().from(auditLog);
const allTransitions = () => t.db.select().from(workflowTransitions);
const requestRow = () =>
  t.db.query.vendorRequests.findFirst({ where: eq(vendorRequests.id, REQUEST_ID) });
const workflowRow = () =>
  t.db.query.workflowInstances.findFirst({ where: eq(workflowInstances.id, WORKFLOW_ID) });

async function expectNoWrites() {
  expect(await allAudits()).toHaveLength(0);
  expect(await allTransitions()).toHaveLength(0);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('POST /api/webhooks/linear — HMAC verification', () => {
  it('rejects an invalid signature with 401 and writes nothing', async () => {
    await seed();
    const res = await post(issuePayload(), { signature: 'deadbeef' });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    await expectNoWrites();
  });

  it('rejects a missing Linear-Signature header with 401', async () => {
    await seed();
    const raw = JSON.stringify(issuePayload());
    const res = await app().request(
      '/api/webhooks/linear',
      webhookInit(raw), // no signature
      env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(401);
    await expectNoWrites();
  });

  it('fails closed (401) when the signing secret is unset', async () => {
    await seed();
    const res = await post(issuePayload(), { environment: envNoSecret });
    expect(res.status).toBe(401);
    await expectNoWrites();
  });
});

describe('POST /api/webhooks/linear — body cap and replay window (AECI-2417)', () => {
  it('413s a declared body over the cap before checking the signature', async () => {
    await seed();
    const raw = JSON.stringify(issuePayload());
    const init = webhookInit(raw, 'not-even-a-signature');
    (init.headers as Record<string, string>)['content-length'] = String(
      LINEAR_WEBHOOK_MAX_BYTES + 1,
    );
    const res = await app().request('/api/webhooks/linear', init, env, fakeExecutionContext());
    expect(res.status).toBe(413);
    await expectNoWrites();
  });

  it('413s a streamed body that runs past the cap', async () => {
    await seed();
    const raw = 'x'.repeat(LINEAR_WEBHOOK_MAX_BYTES + 1);
    const res = await app().request(
      '/api/webhooks/linear',
      webhookInit(raw, sign(raw)),
      env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(413);
    await expectNoWrites();
  });

  it('401s a signed delivery older than a minute, and writes nothing', async () => {
    await seedCorrection();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await post(
      issuePayload({ webhookTimestamp: Date.now() - LINEAR_WEBHOOK_MAX_SKEW_MS - 5_000 }),
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'webhooks.linear.stale' }),
    );
    await expectNoWrites();
    warn.mockRestore();
  });

  it('401s a signed delivery dated more than a minute ahead', async () => {
    await seedCorrection();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await post(
      issuePayload({ webhookTimestamp: Date.now() + LINEAR_WEBHOOK_MAX_SKEW_MS + 5_000 }),
    );
    expect(res.status).toBe(401);
    await expectNoWrites();
    vi.mocked(console.warn).mockRestore();
  });

  it('applies a delivery a few seconds old', async () => {
    await seedCorrection();
    const res = await post(issuePayload({ webhookTimestamp: Date.now() - 5_000 }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as Rec).applied).toBe(true);
  });
});

describe('POST /api/webhooks/linear — state → status mapping (corrections)', () => {
  it('forwards the audit row and the transition in ONE request (AECI-1112)', async () => {
    await seedCorrection();
    const intake = stubPosthogIntake();
    try {
      const res = await post(issuePayload({ stateType: 'completed', stateName: 'Done' }), {
        environment: { ...env, POSTHOG_PROJECT_KEY: 'phc_test' },
      });
      expect(res.status).toBe(200);

      expect(intake.auditRequests()).toHaveLength(1);
      const messages = intake.auditRequests()[0]!.messages;
      expect(messages).toHaveLength(2);
      expect(messages[0]).toMatch(/^audit vendor_request\./);
      expect(messages[1]).toBe(`workflow open→resolved ${WORKFLOW_ID}`);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps completed → resolved: updates status, mirrors the instance, records transition + audit', async () => {
    await seedCorrection();
    const res = await post(issuePayload({ stateType: 'completed', stateName: 'Done' }));

    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ ok: true, applied: true });

    const request = await requestRow();
    expect(request!.status).toBe('resolved');
    expect(request!.resolvedAt).not.toBeNull();
    // No resolving admin: the actor is the workflow.
    expect(request!.resolvedById).toBeNull();
    // AECI-261: the webhook persists the issue permalink onto the request row.
    expect(request!.linearIssueUrl).toBe('https://linear.app/acme/issue/AECI-1');

    const wf = await workflowRow();
    expect(wf!.currentState).toBe('resolved');
    expect(wf!.finalOutcome).toBe('completed');
    expect(wf!.completedAt).not.toBeNull();

    const transitions = await allTransitions();
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      workflowId: WORKFLOW_ID,
      fromState: 'open',
      toState: 'resolved',
      actorId: null,
    });
    expect(transitions[0]!.metadata).toMatchObject({
      source: 'linear-webhook',
      actor_type: 'workflow',
      linear_action: 'update',
      linear_issue_id: ISSUE_ID,
      linear_state_type: 'completed',
      linear_state_name: 'Done',
    });

    const audits = await allAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'workflow',
      action: 'vendor_request.status_changed',
      entityType: 'vendor_request',
      entityId: REQUEST_ID,
      beforeState: { status: 'open' },
      afterState: { status: 'resolved' },
    });
  });

  it('maps canceled → rejected with finalOutcome rejected', async () => {
    await seedCorrection();
    const res = await post(issuePayload({ stateType: 'canceled', stateName: 'Canceled' }));
    expect(res.status).toBe(200);
    expect((await requestRow())!.status).toBe('rejected');
    const wf = await workflowRow();
    expect(wf!.currentState).toBe('rejected');
    expect(wf!.finalOutcome).toBe('rejected');
    expect((await allTransitions())[0]).toMatchObject({ fromState: 'open', toState: 'rejected' });
  });

  it('maps started → in_review without resolving (non-terminal)', async () => {
    await seed();
    const res = await post(issuePayload({ stateType: 'started', stateName: 'In Progress' }));
    expect(res.status).toBe(200);
    const request = await requestRow();
    expect(request!.status).toBe('in_review');
    expect(request!.resolvedAt).toBeNull(); // set/cleared, never left stale
    const wf = await workflowRow();
    expect(wf!.currentState).toBe('in_review');
    expect(wf!.completedAt).toBeNull();
    expect(wf!.finalOutcome).toBeNull();
  });

  it('clears resolvedAt/completedAt/finalOutcome when a resolved request is reopened', async () => {
    // Reverse transition: an admin moves a Done issue back to In Progress
    // (resolved → in_review). The terminal fields must be cleared, not left stale.
    await seedCorrection({ currentState: 'resolved', requestStatus: 'resolved' });
    // Pre-set the terminal fields so we can prove they are cleared.
    await t.db
      .update(vendorRequests)
      .set({ resolvedAt: '2026-06-01T00:00:00.000Z' })
      .where(eq(vendorRequests.id, REQUEST_ID));
    await t.db
      .update(workflowInstances)
      .set({ completedAt: '2026-06-01T00:00:00.000Z', finalOutcome: 'completed' })
      .where(eq(workflowInstances.id, WORKFLOW_ID));

    const res = await post(issuePayload({ stateType: 'started', stateName: 'In Progress' }));
    expect(res.status).toBe(200);
    const request = await requestRow();
    expect(request!.status).toBe('in_review');
    expect(request!.resolvedAt).toBeNull();
    const wf = await workflowRow();
    expect(wf!.currentState).toBe('in_review');
    expect(wf!.completedAt).toBeNull();
    expect(wf!.finalOutcome).toBeNull();
    expect((await allTransitions())[0]).toMatchObject({
      fromState: 'resolved',
      toState: 'in_review',
    });
  });
});

describe('POST /api/webhooks/linear — the instance was pruned (AECI-1913)', () => {
  /** A linked request with no workflow instance: the legal retention prune deletes an
   *  instance four years after its last action, and the request keeps the issue id. */
  async function seedPrunedRequest(kind: 'claim' | 'correction', status = 'resolved') {
    await t.db.insert(vendorRequests).values({
      id: REQUEST_ID,
      kind,
      targetType: 'vendor',
      targetId: 'tgt-1',
      submitterEmail: 'submitter@vendor.com',
      body: 'A seeded vendor request.',
      status,
      linearIssueId: ISSUE_ID,
    });
  }

  it('resolves the request by its own issue id and re-creates the instance in the batch', async () => {
    await seedPrunedRequest('correction');
    const res = await post(issuePayload({ stateType: 'started', stateName: 'In Progress' }));

    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: true });
    expect((await requestRow())!.status).toBe('in_review');

    const instances = await t.db.select().from(workflowInstances);
    expect(instances).toHaveLength(1);
    expect(instances[0]).toMatchObject({
      workflowType: 'correction_request',
      entityId: REQUEST_ID,
      linearIssueId: ISSUE_ID,
      currentState: 'in_review',
      completedAt: null,
      finalOutcome: null,
    });
    const transitions = await allTransitions();
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      workflowId: instances[0]!.id,
      fromState: 'resolved',
      toState: 'in_review',
    });
    expect(await allAudits()).toHaveLength(1);
  });

  it('re-creates a claim instance as vendor_claim', async () => {
    await seedPrunedRequest('claim', 'open');
    const res = await post(issuePayload({ stateType: 'started', stateName: 'In Progress' }));

    expect((await res.json()) as Rec).toMatchObject({ applied: true });
    const [instance] = await t.db.select().from(workflowInstances);
    expect(instance).toMatchObject({ workflowType: 'vendor_claim', currentState: 'in_review' });
  });

  it('a concurrent delivery that restored the instance first fails this batch whole', async () => {
    await seedPrunedRequest('correction');
    const batch = t.db.$client.exclusive.bind(t.db.$client);
    const spy = vi.spyOn(t.db.$client, 'exclusive').mockImplementationOnce(async (stmts) => {
      // The other delivery commits its restore between this one's read and its batch.
      await t.db.insert(workflowInstances).values({
        id: 'restored-request-' + REQUEST_ID,
        workflowType: 'correction_request',
        entityId: REQUEST_ID,
        currentState: 'in_review',
        linearIssueId: ISSUE_ID,
      });
      return batch(stmts);
    });
    const res = await post(issuePayload({ stateType: 'started', stateName: 'In Progress' }));
    spy.mockRestore();

    // Not acknowledged, so Linear redelivers it against the restored row.
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await t.db.select().from(workflowInstances)).toHaveLength(1);
    expect(await allTransitions()).toHaveLength(0);
    expect((await requestRow())!.status).toBe('resolved');
  });

  it('still answers unknown issue when no request carries the id', async () => {
    const res = await post(issuePayload());
    expect((await res.json()) as Rec).toMatchObject({ applied: false, reason: 'unknown issue' });
    await expectNoWrites();
  });
});

describe('POST /api/webhooks/linear — no-ops', () => {
  it('is a no-op for an unknown issue id', async () => {
    await seed({ linearIssueId: 'some-other-issue' });
    const res = await post(issuePayload());
    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: false, reason: 'unknown issue' });
    await expectNoWrites();
  });

  it('scopes the lookup to vendor-request workflow types (ignores review_moderation)', async () => {
    // A review_moderation instance with the SAME linear_issue_id must not match.
    await seed({ workflowType: 'review_moderation' });
    const res = await post(issuePayload());
    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: false, reason: 'unknown issue' });
    await expectNoWrites();
  });

  it('is a no-op when the workflow instance is orphaned (request missing)', async () => {
    await seed({ omitRequest: true });
    const res = await post(issuePayload());
    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: false });
    await expectNoWrites();
  });

  it('is a no-op for a non-Issue payload type', async () => {
    await seed();
    const res = await post(issuePayload({ type: 'Comment' }));
    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: false });
    await expectNoWrites();
  });

  it('is a no-op for a create action (only state changes sync)', async () => {
    await seed();
    const res = await post(issuePayload({ action: 'create' }));
    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: false });
    await expectNoWrites();
  });

  it('is a no-op when the issue carries no state', async () => {
    await seed();
    const res = await post(issuePayload({ omitState: true }));
    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: false });
    await expectNoWrites();
  });

  it('is a no-op when the mapped status already matches', async () => {
    await seed({ requestStatus: 'resolved' });
    const res = await post(issuePayload({ stateType: 'completed' }));
    expect(res.status).toBe(200);
    expect((await res.json()) as Rec).toMatchObject({ applied: false, reason: 'already in sync' });
    await expectNoWrites();
  });
});

describe('POST /api/webhooks/linear — a claim is decided on AECi only (AECI-1421)', () => {
  it.each([
    ['rejected', 'unstarted', 'Todo'],
    ['rejected', 'backlog', 'Backlog'],
    ['rejected', 'started', 'In Progress'],
    ['rejected', 'completed', 'Done'],
    ['resolved', 'triage', 'Triage'],
    ['resolved', 'canceled', 'Canceled'],
  ])(
    'a %s claim stays put when its issue moves to %s, acks terminal, writes nothing',
    async (status, stateType, stateName) => {
      await seed({ requestStatus: status, currentState: status });
      const res = await post(issuePayload({ stateType, stateName }));
      expect(res.status).toBe(200);
      expect((await res.json()) as Rec).toEqual({ ok: true, applied: false, reason: 'terminal' });
      expect((await requestRow())!.status).toBe(status);
      expect((await workflowRow())!.currentState).toBe(status);
      await expectNoWrites();
    },
  );

  it('the echo of our own push on a resolved claim is already in sync', async () => {
    await seed({ requestStatus: 'resolved', currentState: 'resolved' });
    const res = await post(issuePayload({ stateType: 'completed', stateName: 'Done' }));
    expect((await res.json()) as Rec).toMatchObject({ applied: false, reason: 'already in sync' });
    await expectNoWrites();
  });

  it.each([
    ['open', 'completed'],
    ['open', 'canceled'],
    ['in_review', 'completed'],
    ['in_review', 'canceled'],
  ])(
    'an undecided (%s) claim is not ended by a %s issue: no write, no status change',
    async (status, stateType) => {
      await seed({ requestStatus: status, currentState: status });
      const res = await post(issuePayload({ stateType }));
      expect(res.status).toBe(200);
      expect((await res.json()) as Rec).toEqual({
        ok: true,
        applied: false,
        reason: 'claim decided on site only',
      });
      expect((await requestRow())!.status).toBe(status);
      await expectNoWrites();
    },
  );

  it('an open claim still moves to in_review when its issue is started', async () => {
    await seed();
    const res = await post(issuePayload({ stateType: 'started', stateName: 'In Progress' }));
    expect((await res.json()) as Rec).toMatchObject({ applied: true, reason: 'open→in_review' });
    expect((await requestRow())!.status).toBe('in_review');
    expect(await allTransitions()).toHaveLength(1);
  });

  it('an in_review claim moves back to open when its issue returns to the backlog', async () => {
    await seed({ requestStatus: 'in_review', currentState: 'in_review' });
    const res = await post(issuePayload({ stateType: 'backlog', stateName: 'Backlog' }));
    expect((await res.json()) as Rec).toMatchObject({ applied: true, reason: 'in_review→open' });
    expect((await requestRow())!.status).toBe('open');
  });

  it('a decided correction can still be reopened from Linear', async () => {
    await seedCorrection({ requestStatus: 'rejected', currentState: 'rejected' });
    const res = await post(issuePayload({ stateType: 'unstarted', stateName: 'Todo' }));
    expect((await res.json()) as Rec).toMatchObject({ applied: true, reason: 'rejected→open' });
    expect((await requestRow())!.status).toBe('open');
  });
});

describe('POST /api/webhooks/linear — request validation', () => {
  it('returns 400 MALFORMED_REQUEST for a body that is not valid JSON', async () => {
    await seed();
    const raw = '{ not valid json';
    const res = await app().request(
      '/api/webhooks/linear',
      webhookInit(raw, sign(raw)), // signed over the malformed bytes → passes HMAC
      env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'MALFORMED_REQUEST',
    );
    await expectNoWrites();
  });

  it('returns 400 VALIDATION_FAILED when the payload misses required fields', async () => {
    await seed();
    const res = await post({ action: 'update', type: 'Issue' } as Rec);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'VALIDATION_FAILED',
    );
    await expectNoWrites();
  });
});
