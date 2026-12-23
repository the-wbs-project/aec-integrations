/**
 * Phase 6.9 admin requests API (AECI-216) on the Drizzle/D1 path (ADR 0016 /
 * AECI-253), against the in-memory D1 harness.
 *
 *   GET   /api/admin/requests
 *   PATCH /api/admin/requests/:id
 *
 * A stub middleware sets the `auth` Variable `requireAdmin()` would (the guard
 * itself is covered in `authz.spec.ts`); the site→Linear sync seam is injected so
 * it can be asserted without a network. The AC matrix: list filters (kind/status)
 * / pagination / read-time duplicate flag (now over REAL `groupBy`) / verbatim
 * domain_match; resolve & reject set status + resolver fields + audit + transition
 * + invoke the sync; terminal → 422; not-found → 404; bad input → 400.
 */

import {
  ApiErrorCode,
  AdminVendorRequestSchema,
  ListVendorRequestsResponseSchema,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  products,
  productVendors,
  profiles,
  vendors,
  vendorRequests,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import { logBatchToPosthog, logToPosthog, submitCount } from '../posthog';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import type { SendCorrectionReply } from '../lib/correction-replies';
import type { fetchAuthAccountsByEmail } from '../lib/supabase-admin';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  createAdminRequestsListHandler,
  createModerateRequestHandler,
  type SyncRequestToLinear,
} from './admin-requests';

// `aeci.request.moderation.action` rides the shared transport; mock it so we can
// assert the per-action metric. The handler also imports `logToPosthog`.
vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

/** The tag arrays recorded for `aeci.request.moderation.action` this test. */
function requestModerationActions(): string[][] {
  return vi
    .mocked(submitCount)
    .mock.calls.filter((call) => call[3] === 'aeci.request.moderation.action')
    .map((call) => call[5] as string[]);
}

// Valid UUIDs — the response schema validates `id`, `target_id`, `resolved_by`.
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TARGET = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';

const ADMIN_AUTH: AuthzVariables['auth'] = {
  userId: ADMIN_ID,
  email: 'admin@aeci.test',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
};

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values({ id: ADMIN_ID, role: 'admin' });
  vi.mocked(submitCount).mockClear();
});
afterEach(() => t.dispose());

/** A `vendor_requests` insert payload (camelCase), defaults overridable. */
function reqRow(
  o: Partial<typeof vendorRequests.$inferInsert> = {},
): typeof vendorRequests.$inferInsert {
  return {
    id: REQUEST_ID,
    kind: 'claim',
    status: 'open',
    targetType: 'product',
    targetId: TARGET_ID,
    submitterEmail: 'submitter@vendor.com',
    submitterName: 'Sam Submitter',
    submitterRole: 'Product Manager',
    domainMatch: 'pending',
    body: 'We build this product and would like to claim the listing.',
    sourceUrl: null,
    linearIssueId: null,
    linearIssueUrl: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    resolvedAt: null,
    resolvedById: null,
    ...o,
  };
}

const seed = (...rows: Array<typeof vendorRequests.$inferInsert>) =>
  t.db.insert(vendorRequests).values(rows);

// ─── GET /api/admin/requests ─────────────────────────────────────────────────

function listApp(
  auth: AuthzVariables['auth'] = ADMIN_AUTH,
  fetchAuthAccounts?: typeof fetchAuthAccountsByEmail,
) {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.use('/api/admin/requests', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.get(
    '/api/admin/requests',
    fetchAuthAccounts
      ? createAdminRequestsListHandler(t.factory, fetchAuthAccounts)
      : createAdminRequestsListHandler(t.factory),
  );
  return app;
}

const getList = (qs = '') =>
  listApp().request(`/api/admin/requests${qs}`, {}, TEST_ENV, fakeExecutionContext());

/** As `getList`, with the AECI-527 GoTrue reviewer-signal seam injected. */
const getListWithSignal = (fetchAuthAccounts: typeof fetchAuthAccountsByEmail, qs = '') =>
  listApp(ADMIN_AUTH, fetchAuthAccounts).request(
    `/api/admin/requests${qs}`,
    {},
    TEST_ENV,
    fakeExecutionContext(),
  );

describe('GET /api/admin/requests', () => {
  it('defaults to status=open, newest-first, page 1, perPage 24', async () => {
    await seed(reqRow());
    const res = await getList();

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const parsed = ListVendorRequestsResponseSchema.parse(await res.json());
    expect(parsed.page).toBe(1);
    expect(parsed.perPage).toBe(24);
    expect(parsed.total).toBe(1);
    expect(parsed.data[0]?.id).toBe(REQUEST_ID);
    expect(parsed.data[0]?.kind).toBe('claim');
    expect(parsed.data[0]?.target_type).toBe('product');
    expect(parsed.data[0]?.linear_issue_id).toBeNull();
    expect(parsed.data[0]?.linear_issue_url).toBeNull();
  });

  it('surfaces linear_issue_url when persisted (AECI-261)', async () => {
    await seed(
      reqRow({
        linearIssueId: 'iss_123',
        linearIssueUrl: 'https://linear.app/aec-integrations/issue/AECI-901',
      }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]?.linear_issue_url).toBe(
      'https://linear.app/aec-integrations/issue/AECI-901',
    );
  });

  it('filters by status=resolved', async () => {
    await seed(reqRow({ status: 'open' }), reqRow({ id: OTHER_TARGET, status: 'resolved' }));
    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getList('?status=resolved')).json(),
    );
    expect(parsed.total).toBe(1);
    expect(parsed.data.every((r) => r.status === 'resolved')).toBe(true);
  });

  it('filters by kind=claim', async () => {
    await seed(
      reqRow({ kind: 'claim' }),
      reqRow({ id: OTHER_TARGET, kind: 'correction', targetId: OTHER_TARGET }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getList('?kind=claim')).json(),
    );
    expect(parsed.total).toBe(1);
    expect(parsed.data.every((r) => r.kind === 'claim')).toBe(true);
  });

  it('filters by kind=correction and status=rejected together', async () => {
    await seed(
      reqRow({ kind: 'correction', status: 'rejected' }),
      reqRow({ id: OTHER_TARGET, kind: 'claim', status: 'rejected' }),
      reqRow({ id: '55555555-5555-4555-8555-555555555555', kind: 'correction', status: 'open' }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getList('?kind=correction&status=rejected')).json(),
    );
    expect(parsed.total).toBe(1);
    expect(parsed.data[0]?.kind).toBe('correction');
    expect(parsed.data[0]?.status).toBe('rejected');
  });

  it('honors page/perPage with the correct slice', async () => {
    const rows = Array.from({ length: 5 }, (_, i) =>
      reqRow({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        createdAt: `2026-06-0${i + 1}T00:00:00.000Z`,
      }),
    );
    await seed(...rows);
    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getList('?page=2&perPage=2')).json(),
    );
    expect(parsed.total).toBe(5);
    expect(parsed.data).toHaveLength(2);
    // Newest-first: page 2 of [05,04,03,02,01] is [03,02].
    expect(parsed.data[0]?.created_at).toBe('2026-06-03T00:00:00.000Z');
    expect(parsed.data[1]?.created_at).toBe('2026-06-02T00:00:00.000Z');
  });

  it('flags is_duplicate via a shared (kind, target) open group (distinct emails)', async () => {
    await seed(
      reqRow({ submitterEmail: 'a@vendor.com' }),
      reqRow({ id: '55555555-5555-4555-8555-555555555555', submitterEmail: 'b@vendor.com' }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data).toHaveLength(2);
    expect(parsed.data.every((r) => r.is_duplicate)).toBe(true);
  });

  it('flags is_duplicate via a shared (submitter_email, target) open group (distinct kinds)', async () => {
    await seed(
      reqRow({ kind: 'claim' }),
      reqRow({ id: '55555555-5555-4555-8555-555555555555', kind: 'correction' }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data).toHaveLength(2);
    expect(parsed.data.every((r) => r.is_duplicate)).toBe(true);
  });

  it('does not flag a lone open request (count 1 minus self)', async () => {
    await seed(reqRow());
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]?.is_duplicate).toBe(false);
  });

  it('flags a resolved row when an open sibling still exists (terminal semantics)', async () => {
    await seed(
      reqRow({ id: REQUEST_ID, status: 'resolved', createdAt: '2026-06-03T00:00:00.000Z' }),
      // The open sibling at TARGET_ID — excluded from a status=resolved page, but
      // counted in the open groupBy.
      reqRow({
        id: '77777777-7777-4777-8777-777777777777',
        status: 'open',
        createdAt: '2026-06-01T00:00:00.000Z',
      }),
      // A resolved row at a different target with no open sibling.
      reqRow({
        id: '66666666-6666-4666-8666-666666666666',
        status: 'resolved',
        targetId: OTHER_TARGET,
        submitterEmail: 'other@vendor.com',
        createdAt: '2026-06-02T00:00:00.000Z',
      }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getList('?status=resolved')).json(),
    );
    expect(parsed.data[0]?.id).toBe(REQUEST_ID);
    expect(parsed.data[0]?.is_duplicate).toBe(true);
    expect(parsed.data[1]?.id).toBe('66666666-6666-4666-8666-666666666666');
    expect(parsed.data[1]?.is_duplicate).toBe(false);
  });

  it('surfaces domain_match verbatim from the DB value', async () => {
    await seed(reqRow({ domainMatch: 'no_match' }));
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]?.domain_match).toBe('no_match');
  });

  it('hydrates target from the products table for a product request (AECI-217)', async () => {
    await t.db.insert(products).values({ id: TARGET_ID, slug: 'procore', name: 'Procore' });
    await seed(reqRow()); // targetType 'product', targetId TARGET_ID
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]?.target).toEqual({ id: TARGET_ID, name: 'Procore', slug: 'procore' });
  });

  it('hydrates target from the vendors table, name from company_name (AECI-217)', async () => {
    const VENDOR_ID = '88888888-8888-4888-8888-888888888888';
    await t.db
      .insert(vendors)
      .values({ id: VENDOR_ID, slug: 'autodesk', companyName: 'Autodesk, Inc.' });
    await seed(reqRow({ targetType: 'vendor', targetId: VENDOR_ID }));
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]?.target).toEqual({
      id: VENDOR_ID,
      name: 'Autodesk, Inc.',
      slug: 'autodesk',
    });
  });

  it('returns target: null when the referenced target row is missing (AECI-217)', async () => {
    await seed(reqRow()); // no product seeded for TARGET_ID
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]?.target).toBeNull();
  });

  it('returns an empty page when no requests match', async () => {
    const res = await getList();
    expect(res.status).toBe(200);
    const parsed = ListVendorRequestsResponseSchema.parse(await res.json());
    expect(parsed.data).toEqual([]);
    expect(parsed.total).toBe(0);
  });

  // ── has_auth_account: the AECI-527 reviewer signal ──────────────────────────

  it('surfaces has_auth_account: true for a claim whose submitter has an auth account', async () => {
    await seed(reqRow({ submitterEmail: 'jane@acme.com' }));
    const fetchAuthAccounts = vi.fn(async () => new Map([['jane@acme.com', { userId: 'u-jane' }]]));

    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getListWithSignal(fetchAuthAccounts)).json(),
    );

    expect(parsed.data[0]?.has_auth_account).toBe(true);
    expect(fetchAuthAccounts).toHaveBeenCalledWith(TEST_ENV, ['jane@acme.com']);
  });

  it('surfaces has_auth_account: false when the submitter has no auth account', async () => {
    await seed(reqRow({ submitterEmail: 'jane@acme.com' }));
    const fetchAuthAccounts = vi.fn(
      async () => new Map<string, { userId: string } | null>([['jane@acme.com', null]]),
    );

    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getListWithSignal(fetchAuthAccounts)).json(),
    );

    expect(parsed.data[0]?.has_auth_account).toBe(false);
  });

  it('leaves has_auth_account null for corrections and never looks their emails up', async () => {
    await seed(
      reqRow({ kind: 'correction', submitterEmail: 'fixer@acme.com' }),
      reqRow({
        id: OTHER_TARGET,
        kind: 'claim',
        submitterEmail: 'jane@acme.com',
        targetId: OTHER_TARGET,
      }),
    );
    const fetchAuthAccounts = vi.fn(async () => new Map([['jane@acme.com', { userId: 'u-jane' }]]));

    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getListWithSignal(fetchAuthAccounts)).json(),
    );

    // Only the claim's email is sent to GoTrue …
    expect(fetchAuthAccounts).toHaveBeenCalledWith(TEST_ENV, ['jane@acme.com']);
    const byKind = new Map(parsed.data.map((r) => [r.kind, r.has_auth_account]));
    expect(byKind.get('claim')).toBe(true);
    // … and the correction reports unknown, not the claim's answer.
    expect(byKind.get('correction')).toBeNull();
  });

  it('leaves has_auth_account null when the seam degrades to an empty map', async () => {
    // TEST_ENV carries no Supabase creds, so the REAL seam short-circuits to an
    // empty map with no fetch — the local posture.
    await seed(reqRow({ submitterEmail: 'jane@acme.com' }));

    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());

    expect(parsed.data[0]?.has_auth_account).toBeNull();
  });
});

// ─── PATCH /api/admin/requests/:id ───────────────────────────────────────────

const noopSync: SyncRequestToLinear = async () => {};

function moderateApp(
  sync: SyncRequestToLinear = noopSync,
  auth: AuthzVariables['auth'] = ADMIN_AUTH,
) {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.use('/api/admin/requests/:id', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.patch('/api/admin/requests/:id', createModerateRequestHandler(t.factory, sync));
  return app;
}

const patchReq = (
  app: Hono<{ Bindings: Env; Variables: AuthzVariables }>,
  body: unknown,
  id = REQUEST_ID,
) =>
  app.request(
    `/api/admin/requests/${id}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
    TEST_ENV,
    fakeExecutionContext(),
  );

/** Open a workflow instance for the seeded request (the submit path normally does). */
const seedWorkflow = (workflowType: string, entityId = REQUEST_ID, currentState = 'open') =>
  t.db
    .insert(workflowInstances)
    .values({ id: crypto.randomUUID(), workflowType, entityId, currentState });

/** A correction row. The generic PATCH refuses claims (AECI-1322), so every
 *  happy-path moderation test runs on a correction. */
const correctionRow = (overrides: Parameters<typeof reqRow>[0] = {}) =>
  reqRow({ kind: 'correction', ...overrides });

describe('PATCH /api/admin/requests/:id', () => {
  it('resolves an open request: status, resolver fields, audit, transition, sync', async () => {
    await seed(
      correctionRow({ linearIssueUrl: 'https://linear.app/aec-integrations/issue/AECI-901' }),
    );
    await seedWorkflow('correction_request');
    const sync = vi.fn<SyncRequestToLinear>(async () => {});

    const res = await patchReq(moderateApp(sync), { action: 'resolve' });
    expect(res.status).toBe(200);
    const body = AdminVendorRequestSchema.parse(await res.json());
    expect(body.status).toBe('resolved');
    expect(body.resolved_by).toBe(ADMIN_ID);
    expect(body.resolved_at).toEqual(expect.any(String));
    expect(body.is_duplicate).toBe(false);
    // AECI-261: the persisted issue url survives the moderation action.
    expect(body.linear_issue_url).toBe('https://linear.app/aec-integrations/issue/AECI-901');

    // Row mutated.
    const [row] = await t.db.select().from(vendorRequests).where(eq(vendorRequests.id, REQUEST_ID));
    expect(row!.status).toBe('resolved');
    expect(row!.resolvedById).toBe(ADMIN_ID);
    expect(row!.resolvedAt).not.toBeNull();

    // Audit row.
    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.action).toBe('vendor_request.resolved');
    expect(audits[0]!.actorId).toBe(ADMIN_ID);
    expect(audits[0]!.beforeState).toEqual({ status: 'open' });
    expect(audits[0]!.afterState).toEqual({ status: 'resolved' });

    // Workflow transition + instance completion.
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.fromState).toBe('open');
    expect(transitions[0]!.toState).toBe('resolved');
    const [wf] = await t.db
      .select()
      .from(workflowInstances)
      .where(eq(workflowInstances.entityId, REQUEST_ID));
    expect(wf!.currentState).toBe('resolved');
    expect(wf!.finalOutcome).toBe('completed');
    expect(wf!.completedAt).not.toBeNull();

    // Site→Linear sync fired post-commit with the full resolution input.
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.mock.calls[0]![2]).toMatchObject({
      requestId: REQUEST_ID,
      linearIssueId: null,
      kind: 'correction',
      toStatus: 'resolved',
      fromStatus: 'open',
      reason: null,
      actorId: ADMIN_ID,
      actorLabel: null,
    });
    expect(sync.mock.calls[0]![2].workflowId).toEqual(expect.any(String));

    expect(requestModerationActions()).toEqual([['action:resolve', 'outcome:ok']]);
  });

  it('rejects an open request: reason recorded in transition/audit, finalOutcome rejected', async () => {
    await seed(correctionRow());
    await seedWorkflow('correction_request');
    const sync = vi.fn<SyncRequestToLinear>(async () => {});

    const res = await patchReq(moderateApp(sync), {
      action: 'reject',
      reason: 'Not a real correction',
    });
    expect(res.status).toBe(200);
    const body = AdminVendorRequestSchema.parse(await res.json());
    expect(body.status).toBe('rejected');

    const audits = await t.db.select().from(auditLog);
    expect(audits[0]!.action).toBe('vendor_request.rejected');
    expect(audits[0]!.metadata).toMatchObject({
      source: 'admin-moderation',
      reason: 'Not a real correction',
    });
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions[0]!.toState).toBe('rejected');
    expect(transitions[0]!.reason).toBe('Not a real correction');
    const [wf] = await t.db
      .select()
      .from(workflowInstances)
      .where(eq(workflowInstances.entityId, REQUEST_ID));
    expect(wf!.finalOutcome).toBe('rejected');
    expect(sync.mock.calls[0]![2]).toMatchObject({
      toStatus: 'rejected',
      reason: 'Not a real correction',
    });
    expect(requestModerationActions()).toEqual([['action:reject', 'outcome:ok']]);
  });

  it('forwards the audit row and the transition in ONE batched request (AECI-1112)', async () => {
    await seed(correctionRow());
    await seedWorkflow('correction_request');
    vi.mocked(logBatchToPosthog).mockClear();
    vi.mocked(logToPosthog).mockClear();

    expect((await patchReq(moderateApp(), { action: 'resolve' })).status).toBe(200);

    expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
    const events = vi.mocked(logBatchToPosthog).mock.calls[0]![3] as {
      message: string;
      source: string;
    }[];
    expect(events.map((e) => e.message)).toEqual([
      `audit vendor_request.resolved ${REQUEST_ID}`,
      expect.stringMatching(/^workflow open→resolved /),
    ]);
    expect(events.every((e) => e.source === 'admin-moderation')).toBe(true);
    // No per-row forward is left behind.
    const perRow = vi
      .mocked(logToPosthog)
      .mock.calls.filter((call) =>
        /^(audit|workflow) /.test(String((call[3] as { message?: string }).message ?? '')),
      );
    expect(perRow).toEqual([]);
  });

  it('allows reject with no reason (reason optional for requests) → reason null', async () => {
    await seed(correctionRow());
    await seedWorkflow('correction_request');
    const res = await patchReq(moderateApp(), { action: 'reject' });
    expect(res.status).toBe(200);
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions[0]!.toState).toBe('rejected');
    expect(transitions[0]!.reason).toBeNull();
  });

  it('hydrates target in the moderation response (AECI-217)', async () => {
    await t.db.insert(products).values({ id: TARGET_ID, slug: 'procore', name: 'Procore' });
    await seed(correctionRow());
    await seedWorkflow('correction_request');
    const res = await patchReq(moderateApp(), { action: 'resolve' });
    const body = AdminVendorRequestSchema.parse(await res.json());
    expect(body.target).toEqual({ id: TARGET_ID, name: 'Procore', slug: 'procore' });
  });

  it('resolves from in_review, recording the real prior state', async () => {
    await seed(correctionRow({ status: 'in_review' }));
    await seedWorkflow('correction_request', REQUEST_ID, 'in_review');
    const res = await patchReq(moderateApp(), { action: 'resolve' });
    expect(res.status).toBe(200);
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions[0]!.fromState).toBe('in_review');
    expect(transitions[0]!.toState).toBe('resolved');
  });

  it('creates the workflow instance on the fly when one is missing', async () => {
    await seed(correctionRow()); // no workflow instance seeded
    const res = await patchReq(moderateApp(), { action: 'resolve' });
    expect(res.status).toBe(200);
    const wfs = await t.db.select().from(workflowInstances);
    expect(wfs).toHaveLength(1);
    expect(wfs[0]!.workflowType).toBe('correction_request');
    expect(wfs[0]!.entityId).toBe(REQUEST_ID);
    expect(wfs[0]!.currentState).toBe('resolved');
    expect(wfs[0]!.finalOutcome).toBe('completed');
  });

  it('returns the canonical 404 envelope for an unknown request id', async () => {
    const sync = vi.fn<SyncRequestToLinear>(async () => {});
    const res = await patchReq(moderateApp(sync), { action: 'resolve' });
    expect(res.status).toBe(404);
    const body = (await res.json()) as {
      error: { code: string; details?: { resource?: string; id?: string } };
    };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.details).toEqual({ resource: 'vendor_request', id: REQUEST_ID });
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect(sync).not.toHaveBeenCalled();
  });

  it('returns 422 INVALID_STATE_TRANSITION for an already-terminal request', async () => {
    await seed(correctionRow({ status: 'resolved' }));
    const sync = vi.fn<SyncRequestToLinear>(async () => {});
    const res = await patchReq(moderateApp(sync), { action: 'reject' });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      ApiErrorCode.INVALID_STATE_TRANSITION,
    );
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect(sync).not.toHaveBeenCalled();
    expect(requestModerationActions()).toEqual([['action:reject', 'outcome:invalid_state']]);
  });

  it('rejects with 400 VALIDATION_FAILED for a missing/unknown action (DB untouched)', async () => {
    await seed(correctionRow());
    const res = await patchReq(moderateApp(), { action: 'frobnicate' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      ApiErrorCode.VALIDATION_FAILED,
    );
    // Validation fails before any DB write.
    const [row] = await t.db.select().from(vendorRequests).where(eq(vendorRequests.id, REQUEST_ID));
    expect(row!.status).toBe('open');
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('rejects with 400 VALIDATION_FAILED when reason exceeds 500 chars', async () => {
    await seed(correctionRow());
    const res = await patchReq(moderateApp(), { action: 'reject', reason: 'x'.repeat(501) });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; field?: string } };
    expect(body.error.code).toBe(ApiErrorCode.VALIDATION_FAILED);
    expect(body.error.field).toBe('reason');
  });

  // ── AECI-1322: claims moderate only via PATCH /api/admin/claims/:id ──────────

  it.each(['resolve', 'reject'] as const)(
    'refuses to %s an open claim with 422 and writes nothing',
    async (action) => {
      await seed(reqRow({ kind: 'claim' }));
      await seedWorkflow('vendor_claim');
      const sync = vi.fn<SyncRequestToLinear>(async () => {});

      const res = await patchReq(moderateApp(sync), { action });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe(ApiErrorCode.INVALID_STATE_TRANSITION);
      expect(body.error.message).toContain('/admin/claims');

      const [row] = await t.db
        .select()
        .from(vendorRequests)
        .where(eq(vendorRequests.id, REQUEST_ID));
      expect(row!.status).toBe('open');
      expect(row!.resolvedById).toBeNull();
      expect(row!.resolvedAt).toBeNull();
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
      expect(await t.db.select().from(workflowTransitions)).toHaveLength(0);
      const [wf] = await t.db
        .select()
        .from(workflowInstances)
        .where(eq(workflowInstances.entityId, REQUEST_ID));
      expect(wf!.currentState).toBe('open');
      expect(sync).not.toHaveBeenCalled();
      expect(requestModerationActions()).toEqual([[`action:${action}`, 'outcome:invalid_state']]);
    },
  );

  it('refuses an in_review claim with the same pointer', async () => {
    await seed(reqRow({ kind: 'claim', status: 'in_review' }));
    const res = await patchReq(moderateApp(), { action: 'resolve' });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('/admin/claims');
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('points an already-terminal claim at /admin/claims too', async () => {
    await seed(reqRow({ kind: 'claim', status: 'resolved' }));
    const res = await patchReq(moderateApp(), { action: 'reject' });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('/admin/claims');
  });
});

describe('GET /api/admin/requests: the pair product of a pair correction (AECI-1828)', () => {
  const PAIR_ID = '77777777-7777-4777-8777-777777777777';

  it('names the pair product on a correction, never on a claim', async () => {
    await t.db.insert(products).values({ id: PAIR_ID, slug: 'other-tool', name: 'Other Tool' });
    await seed(
      reqRow({ kind: 'correction', contextProductId: PAIR_ID }),
      reqRow({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        kind: 'claim',
        contextProductId: PAIR_ID,
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    const correction = parsed.data.find((r) => r.kind === 'correction')!;
    expect(correction.pair_product).toEqual({
      id: PAIR_ID,
      name: 'Other Tool',
      slug: 'other-tool',
    });
    expect(parsed.data.find((r) => r.kind === 'claim')!.pair_product).toBeNull();
  });
});

// ─── AECI-1948: the admin record, the outcome email and In review ────────────

describe('AECI-1948: corrections link to the admin record', () => {
  const OWNED_VENDOR = '55555555-5555-4555-8555-555555555555';
  const AECI_VENDOR = '66666666-6666-4666-8666-666666666666';
  const SECOND_VENDOR = '99999999-9999-4999-8999-999999999999';

  beforeEach(async () => {
    await t.db.insert(vendors).values([
      {
        id: OWNED_VENDOR,
        slug: 'owned',
        companyName: 'Owned Co',
        ownedAt: '2026-11-01T00:00:00.000Z',
      },
      { id: AECI_VENDOR, slug: 'aeci-held', companyName: 'Held By AECi' },
      { id: SECOND_VENDOR, slug: 'second', companyName: 'Second Co' },
    ]);
  });

  it('names a vendor target itself, held when it owns its record', async () => {
    await seed(
      correctionRow({ targetType: 'vendor', targetId: OWNED_VENDOR }),
      correctionRow({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        targetType: 'vendor',
        targetId: AECI_VENDOR,
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getList('?kind=correction')).json(),
    );
    expect(parsed.data.map((r) => r.record_vendor)).toEqual([
      { id: OWNED_VENDOR, name: 'Owned Co', held: true },
      { id: AECI_VENDOR, name: 'Held By AECi', held: false },
    ]);
  });

  it('names the owned vendor of a product before its primary vendor', async () => {
    await t.db.insert(products).values({ id: TARGET_ID, slug: 'tool', name: 'Tool' });
    await t.db.insert(productVendors).values([
      { productId: TARGET_ID, vendorId: AECI_VENDOR, isPrimary: true },
      { productId: TARGET_ID, vendorId: OWNED_VENDOR, isPrimary: false },
    ]);
    await seed(correctionRow());
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]!.record_vendor).toEqual({
      id: OWNED_VENDOR,
      name: 'Owned Co',
      held: true,
    });
  });

  it('names the primary vendor of a product AECi holds, with held false', async () => {
    await t.db.insert(products).values({ id: TARGET_ID, slug: 'tool', name: 'Tool' });
    await t.db.insert(productVendors).values([
      { productId: TARGET_ID, vendorId: SECOND_VENDOR, isPrimary: false },
      { productId: TARGET_ID, vendorId: AECI_VENDOR, isPrimary: true },
    ]);
    await seed(correctionRow());
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data[0]!.record_vendor).toEqual({
      id: AECI_VENDOR,
      name: 'Held By AECi',
      held: false,
    });
  });

  it('is null for a product with no vendor, a missing target and every claim', async () => {
    await t.db.insert(products).values({ id: TARGET_ID, slug: 'tool', name: 'Tool' });
    await seed(
      correctionRow(),
      correctionRow({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        targetId: OTHER_TARGET,
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
      reqRow({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        kind: 'claim',
        targetType: 'vendor',
        targetId: OWNED_VENDOR,
        createdAt: '2026-04-01T00:00:00.000Z',
      }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(await (await getList()).json());
    expect(parsed.data.map((r) => r.record_vendor)).toEqual([null, null, null]);
  });

  it('returns record_vendor on the PATCH confirmation', async () => {
    await seed(correctionRow({ targetType: 'vendor', targetId: OWNED_VENDOR }));
    const res = await patchReq(moderateApp(), { action: 'resolve' });
    const body = AdminVendorRequestSchema.parse(await res.json());
    expect(body.record_vendor).toEqual({ id: OWNED_VENDOR, name: 'Owned Co', held: true });
  });
});

describe('AECI-1948: the In review filter', () => {
  it('lists in_review corrections, which no filter reached before', async () => {
    await seed(
      correctionRow({ status: 'in_review' }),
      correctionRow({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'open',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
    );
    const parsed = ListVendorRequestsResponseSchema.parse(
      await (await getList('?kind=correction&status=in_review')).json(),
    );
    expect(parsed.total).toBe(1);
    expect(parsed.data.map((r) => r.id)).toEqual([REQUEST_ID]);
  });
});

describe('AECI-1948: the outcome email to the sender', () => {
  /** A moderation app with the `correction-decided` sender injected, and the
   *  execution context kept so the test can await what went to `waitUntil`. */
  function emailApp(send: SendCorrectionReply) {
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.use('/api/admin/requests/:id', async (c, next) => {
      c.set('auth', ADMIN_AUTH);
      await next();
    });
    app.patch('/api/admin/requests/:id', createModerateRequestHandler(t.factory, noopSync, send));
    return app;
  }

  async function decide(send: SendCorrectionReply, body: unknown) {
    const ctx = fakeExecutionContext();
    const res = await emailApp(send).request(
      `/api/admin/requests/${REQUEST_ID}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      TEST_ENV,
      ctx,
    );
    await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map(([p]) => p));
    return res;
  }

  beforeEach(async () => {
    await t.db.insert(products).values({ id: TARGET_ID, slug: 'procore', name: 'Procore' });
  });

  it('emails the sender on resolve with the note, after the audit row commits', async () => {
    await seed(correctionRow());
    const send = vi.fn<SendCorrectionReply>(async () => 'sent');

    const res = await decide(send, { action: 'resolve', reason: '  We fixed the formats.  ' });
    expect(res.status).toBe(200);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toEqual({
      to: 'submitter@vendor.com',
      requestId: REQUEST_ID,
      listing: { name: 'Procore', path: '/products/procore' },
      sentAt: '2026-06-01T00:00:00.000Z',
      reply: { kind: 'resolved', note: 'We fixed the formats.' },
      dedupeKey: `correction-decided:${REQUEST_ID}`,
    });

    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.action).toBe('vendor_request.resolved');
    expect(audits[0]!.metadata).toMatchObject({ reason: 'We fixed the formats.' });
  });

  it('emails the sender on reject with the reason', async () => {
    await seed(correctionRow({ targetType: 'vendor', targetId: OTHER_TARGET }));
    await t.db.insert(vendors).values({ id: OTHER_TARGET, slug: 'acme', companyName: 'Acme' });
    const send = vi.fn<SendCorrectionReply>(async () => 'sent');

    await decide(send, { action: 'reject', reason: 'The source does not say this.' });

    expect(send.mock.calls[0]![1]).toMatchObject({
      listing: { name: 'Acme', path: '/vendors/acme' },
      reply: { kind: 'rejected', note: 'The source does not say this.' },
    });
  });

  it('sends a null note when the operator wrote none', async () => {
    await seed(correctionRow());
    const send = vi.fn<SendCorrectionReply>(async () => 'sent');
    await decide(send, { action: 'resolve', reason: '   ' });
    expect(send.mock.calls[0]![1].reply).toEqual({ kind: 'resolved', note: null });
  });

  it('keeps the decision when the send fails', async () => {
    await seed(correctionRow());
    const send = vi.fn<SendCorrectionReply>(async () => 'failed');

    const res = await decide(send, { action: 'reject', reason: 'No public source.' });
    expect(res.status).toBe(200);
    const [row] = await t.db.select().from(vendorRequests).where(eq(vendorRequests.id, REQUEST_ID));
    expect(row!.status).toBe('rejected');
    expect(await t.db.select().from(auditLog)).toHaveLength(1);
  });

  it('sends nothing when another admin decided first (a lost race)', async () => {
    await seed(correctionRow());
    const send = vi.fn<SendCorrectionReply>(async () => 'sent');
    // The other admin's decision lands between this request's preload and its batch.
    const batch = t.db.$client.exclusive.bind(t.db.$client);
    const spy = vi.spyOn(t.db.$client, 'exclusive').mockImplementationOnce(async (stmts) => {
      await t.db
        .update(vendorRequests)
        .set({ status: 'resolved' })
        .where(eq(vendorRequests.id, REQUEST_ID));
      return batch(stmts);
    });

    const res = await decide(send, { action: 'reject', reason: 'Too late.' });
    expect(res.status).toBe(200);
    expect(send).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('sends nothing on a refused decision', async () => {
    await seed(correctionRow({ status: 'resolved' }));
    const send = vi.fn<SendCorrectionReply>(async () => 'sent');
    const res = await decide(send, { action: 'resolve' });
    expect(res.status).toBe(422);
    expect(send).not.toHaveBeenCalled();
  });
});
