/**
 * The request to AECi for a move the caller cannot make (AECI-2449 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8).
 *
 *   POST /api/vendor/integrations/:id/move-requests
 *   POST /api/vendor/move-requests/:id/withdraw
 *   GET  /api/vendor/move-requests
 *
 * Real migrations on in-memory SQLite. The fixture: Procore owns a claimed direct row
 * from its module (Procore Project Financials) to Sage 300, and a claimed row an
 * Integration platform (Workato) delivers on the same pair. Sage is the other endpoint
 * vendor. Acme makes the product a move would join.
 */

import {
  IntegrationMoveRequestResponseSchema,
  ListVendorIntegrationMoveRequestsResponseSchema,
  ListVendorNotificationsResponseSchema,
} from '@aeci/shared';
import { and, eq } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/algolia-sync', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/algolia-sync')>();
  return { ...real, syncIndexTargets: vi.fn(async () => []) };
});
vi.mock('../lib/email', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/email')>();
  return {
    ...real,
    sendMoveRequestSubmittedNotification: vi.fn(async () => ({ status: 'sent' })),
  };
});

import type { DbContext } from '../db/client';
import {
  auditLog,
  connectorEvidencedPairs,
  integrationFieldChallenges,
  integrationMoveRequests,
  integrations,
  productExtensions,
  productVendors,
  products,
  profiles,
  vendors,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import worker from '../index';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import { auditInsert } from '../lib/audit';
import type { AuthzVariables } from '../lib/authz';
import { sendMoveRequestSubmittedNotification } from '../lib/email';
import type { DbFactory } from '../lib/handler-utils';
import { MOVE_REQUEST_ACTION, moveRequestDecisionNotice } from '../lib/integration-move-requests';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import {
  createListVendorMoveRequestsHandler,
  createSubmitMoveRequestHandler,
  createWithdrawMoveRequestHandler,
} from './vendor-integration-move-requests';
import { createRetireIntegrationHandler } from './vendor-integration-retire';
import { createListVendorNotificationsHandler } from './vendor-notifications';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const V_PROCORE = uuid(1);
const V_SAGE = uuid(2);
const V_ACME = uuid(3);
const V_WORKATO = uuid(4);
const V_RIVETS = uuid(5);
const V_OUTSIDER = uuid(6);

const P_PROCORE = uuid(10);
const P_PPF = uuid(11);
const P_SAGE = uuid(12);
const P_ACME = uuid(13);
const P_WORKATO = uuid(14);
const P_RIVETS = uuid(15);
const P_OUT = uuid(16);

const I_DIRECT = uuid(30); // PPF → Sage, owner Procore, claimed
const I_IPAAS = uuid(31); // PPF → Sage, delivered by Workato, owner Procore, claimed
const E_RIVETS = uuid(32); // PPF ↔ Sage pair, delivered by Rivets Sync, claimed

const SEAT = uuid(101);
const AUTH: AuthzVariables['auth'] = {
  userId: SEAT,
  email: 'seat@example.test',
  role: 'vendor_admin',
  vendorId: V_SAGE,
  entitlementTier: 'unclaimed',
  entitlement: null,
};
const as = (vendorId: string): AuthzVariables['auth'] => ({ ...AUTH, vendorId });

const holder: { ctx: DbContext | null } = { ctx: null };

vi.mock('../db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/client')>()),
  getDb: () => holder.ctx,
}));

vi.mock('../lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authz')>();
  const stub =
    (): MiddlewareHandler<{ Bindings: Env; Variables: AuthzVariables }> => async (c, next) => {
      if (!c.req.header('authorization')) {
        return c.json({ error: { code: 'UNAUTHENTICATED', message: 'No session' } }, 401);
      }
      c.set('auth', AUTH);
      await next();
    };
  return { ...actual, requireVendor: stub };
});

let t: TestDb;
const CLAIMED_AT = '2026-11-01T00:00:00.000Z';

beforeEach(async () => {
  vi.mocked(sendMoveRequestSubmittedNotification).mockClear();
  t = await makeTestDb();
  holder.ctx = t.dbCtx;
  await t.db.insert(vendors).values([
    { id: V_PROCORE, slug: 'procore', companyName: 'Procore Technologies' },
    { id: V_SAGE, slug: 'sage', companyName: 'Sage' },
    { id: V_ACME, slug: 'acme', companyName: 'Acme' },
    { id: V_WORKATO, slug: 'workato', companyName: 'Workato' },
    { id: V_RIVETS, slug: 'rivets', companyName: 'Rivets Sync' },
    { id: V_OUTSIDER, slug: 'outsider', companyName: 'Outsider' },
  ]);
  const promoted = { promotionStatus: 'promoted' } as const;
  await t.db.insert(products).values([
    { id: P_PROCORE, slug: 'procore', name: 'Procore', ...promoted },
    { id: P_PPF, slug: 'procore-pf', name: 'Procore Project Financials', ...promoted },
    { id: P_SAGE, slug: 'sage-300', name: 'Sage 300', ...promoted },
    { id: P_ACME, slug: 'acme-erp', name: 'Acme ERP', ...promoted },
    {
      id: P_WORKATO,
      slug: 'workato',
      name: 'Workato',
      productRole: 'connector',
      connectorKind: 'integration_platform',
      ...promoted,
    },
    {
      id: P_RIVETS,
      slug: 'rivets-sync',
      name: 'Rivets Sync',
      productRole: 'connector',
      connectorKind: 'sync_service',
      ...promoted,
    },
    { id: P_OUT, slug: 'outside', name: 'Outside', ...promoted },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_PROCORE, vendorId: V_PROCORE },
    { productId: P_PPF, vendorId: V_PROCORE },
    { productId: P_SAGE, vendorId: V_SAGE },
    { productId: P_ACME, vendorId: V_ACME },
    { productId: P_WORKATO, vendorId: V_WORKATO },
    { productId: P_RIVETS, vendorId: V_RIVETS },
    { productId: P_OUT, vendorId: V_OUTSIDER },
  ]);
  await t.db
    .insert(productExtensions)
    .values({ productId: P_PPF, hostProductId: P_PROCORE, kind: 'module' });
  await t.db.insert(profiles).values({ id: SEAT, role: 'vendor_admin', vendorId: V_SAGE });
  const claimed = { builtByVendorId: V_PROCORE, claimedAt: CLAIMED_AT };
  await t.db.insert(integrations).values([
    {
      id: I_DIRECT,
      name: 'Procore PF for Sage',
      sourceProductId: P_PPF,
      targetProductId: P_SAGE,
      mechanismKind: 'api',
      ...claimed,
    },
    {
      id: I_IPAAS,
      name: 'Workato recipe',
      sourceProductId: P_PPF,
      targetProductId: P_SAGE,
      mechanismKind: 'iPaaS',
      poweredByProductId: P_WORKATO,
      ...claimed,
    },
  ]);
  await t.db.insert(connectorEvidencedPairs).values({
    id: E_RIVETS,
    connectorProductId: P_RIVETS,
    productAId: P_PPF,
    productBId: P_SAGE,
    name: 'Rivets Sync for Sage',
    direction: 'a_to_b',
    builtByVendorId: V_RIVETS,
    claimedAt: CLAIMED_AT,
  });
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth'], dbFor: DbFactory = t.factory) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.post('/api/vendor/integrations/:id/move-requests', createSubmitMoveRequestHandler(dbFor));
  a.post('/api/vendor/move-requests/:id/withdraw', createWithdrawMoveRequestHandler(dbFor));
  a.get('/api/vendor/move-requests', createListVendorMoveRequestsHandler(dbFor));
  a.get('/api/vendor/notifications', createListVendorNotificationsHandler(dbFor));
  a.post('/api/vendor/integrations/:id/retire', createRetireIntegrationHandler(dbFor));
  return a;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

async function call(
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  auth: AuthzVariables['auth'] = AUTH,
): Promise<{ status: number; body: JsonBody; tags: string[] }> {
  const send = vi.fn().mockResolvedValue(undefined);
  const env: Env = {
    ...TEST_ENV,
    CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  const execCtx = fakeExecutionContext();
  const res = await app(auth).request(
    path,
    {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    },
    env,
    execCtx,
  );
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  return {
    status: res.status,
    body: (await res.json()) as JsonBody,
    tags: send.mock.calls.flatMap((c) => (c[0] as { tags: string[] }).tags),
  };
}

const submit = (id: string, body: unknown, auth: AuthzVariables['auth'] = AUTH) =>
  call('POST', `/api/vendor/integrations/${id}/move-requests`, body, auth);
const withdraw = (id: string, auth: AuthzVariables['auth'] = AUTH) =>
  call('POST', `/api/vendor/move-requests/${id}/withdraw`, undefined, auth);

const NOTE = 'This was filed on the module. It belongs on Procore.';

/** Sage's "Report wrong product": PPF → Procore on the direct row. */
const wrongProduct = { from_product_id: P_PPF, to_product_id: P_PROCORE, note: NOTE };

const requestRows = () => t.db.select().from(integrationMoveRequests);
const auditRows = (action: string) =>
  t.db.select().from(auditLog).where(eq(auditLog.action, action));

describe('each lane reason', () => {
  it('not_owner: an endpoint vendor that is not the owner reports the wrong product', async () => {
    const res = await submit(I_DIRECT, wrongProduct);
    expect(res.status).toBe(201);
    const { request } = IntegrationMoveRequestResponseSchema.parse(res.body);
    expect(request).toMatchObject({
      integration_id: I_DIRECT,
      anchor: 'integration',
      integration_name: 'Procore PF for Sage',
      reason_code: 'not_owner',
      status: 'open',
      note: NOTE,
      from_product: { id: P_PPF, slug: 'procore-pf' },
      to_product: { id: P_PROCORE, slug: 'procore' },
      unchanged_product: { id: P_SAGE, slug: 'sage-300' },
      decision_reason: null,
      pair_path: '/products/procore-pf/integrations/sage-300',
    });
    const [row] = await requestRows();
    expect(row).toMatchObject({
      vendorId: V_SAGE,
      profileId: SEAT,
      fromProductId: P_PPF,
      toProductId: P_PROCORE,
      reasonCode: 'not_owner',
    });
  });

  it('company_change: the owner changes the other side away from a company with an open contest', async () => {
    await t.db.insert(integrationFieldChallenges).values({
      id: uuid(500),
      integrationId: I_DIRECT,
      field: 'name',
      currentValue: 'Procore PF for Sage',
      proposedValue: 'Sage link',
      reason: 'Our name',
      submitterVendorId: V_SAGE,
      routedTo: 'owner',
      ownerVendorId: V_PROCORE,
      status: 'open',
    });
    const res = await submit(
      I_DIRECT,
      { from_product_id: P_SAGE, to_product_id: P_ACME },
      as(V_PROCORE),
    );
    expect(res.status).toBe(201);
    expect(res.body['request']).toMatchObject({ reason_code: 'company_change', note: null });
  });

  it('connector_delivered: the owner of a row an Integration platform delivers', async () => {
    const res = await submit(
      I_IPAAS,
      { from_product_id: P_PPF, to_product_id: P_PROCORE },
      as(V_PROCORE),
    );
    expect(res.status).toBe(201);
    expect(res.body['request']).toMatchObject({
      reason_code: 'connector_delivered',
      anchor: 'integration',
    });
  });

  it('connector_delivered: a Sync Service owner that no longer lists its connector', async () => {
    // The move refuses this owner with "ask AEC Integrations" (AECI-2448), so the
    // request must not answer "not needed".
    await t.db.delete(productVendors).where(eq(productVendors.productId, P_RIVETS));
    const res = await submit(
      E_RIVETS,
      { from_product_id: P_PPF, to_product_id: P_PROCORE },
      as(V_RIVETS),
    );
    expect(res.status).toBe(201);
    expect(res.body['request']).toMatchObject({
      reason_code: 'connector_delivered',
      anchor: 'evidenced_pair',
    });
  });
});

describe('refusals', () => {
  it('a lane 1 move the owner can make itself is 409 INTEGRATION_MOVE_NOT_NEEDED', async () => {
    const res = await submit(
      I_DIRECT,
      { from_product_id: P_PPF, to_product_id: P_PROCORE },
      as(V_PROCORE),
    );
    expect(res.status).toBe(409);
    expect(res.body['error']).toMatchObject({
      code: 'INTEGRATION_MOVE_NOT_NEEDED',
      details: { lane: 1 },
    });
    expect(await requestRows()).toHaveLength(0);
  });

  it('a lane 5 stop refuses with its own code, before the duplicate check', async () => {
    await submit(I_DIRECT, wrongProduct);
    await t.db
      .update(integrations)
      .set({ retiredAt: CLAIMED_AT, retiredBy: 'owner' })
      .where(eq(integrations.id, I_DIRECT));
    const res = await submit(I_DIRECT, wrongProduct);
    expect(res.status).toBe(409);
    expect(res.body['error']['code']).toBe('INTEGRATION_RETIRED');
  });

  it('a second open request by the same vendor is 409 INTEGRATION_MOVE_REQUEST_EXISTS', async () => {
    const first = await submit(I_DIRECT, wrongProduct);
    const second = await submit(I_DIRECT, { from_product_id: P_PPF, to_product_id: P_ACME });
    expect(second.status).toBe(409);
    expect(second.body['error']).toMatchObject({
      code: 'INTEGRATION_MOVE_REQUEST_EXISTS',
      details: { request_id: first.body['request']['id'] },
    });
    expect(await requestRows()).toHaveLength(1);
  });

  it('the partial unique index backs the duplicate rule, and frees the key once closed', async () => {
    const insert = async (id: number, status: string) =>
      await t.run(
        `INSERT INTO integration_move_requests (id, integration_id, vendor_id, from_product_id,
             to_product_id, reason_code, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'not_owner', ?, '2026-12-01', '2026-12-01')`,
        uuid(id),
        I_DIRECT,
        V_SAGE,
        P_PPF,
        P_PROCORE,
        status,
      );
    await insert(700, 'open');
    await expect(insert(701, 'open')).rejects.toThrow(
      /UNIQUE constraint failed: integration_move_requests/,
    );
    await insert(702, 'withdrawn');
    await insert(703, 'declined');
  });

  it('a racing second submit loses on the index and answers the same 409', async () => {
    // The pre-read sees nothing: the winner lands between it and the batch.
    const winner = uuid(800);
    const racing: DbFactory = (env) => {
      const ctx = t.factory(env);
      const batch = ctx.db.batch.bind(ctx.db);
      ctx.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
        await t.run(
          `INSERT INTO integration_move_requests (id, integration_id, vendor_id, from_product_id,
               to_product_id, reason_code, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'not_owner', 'open', '2026-12-01', '2026-12-01')`,
          winner,
          I_DIRECT,
          V_SAGE,
          P_PPF,
          P_ACME,
        );
        return batch(stmts);
      }) as unknown as typeof ctx.db.batch;
      return ctx;
    };
    const res = await app(AUTH, racing).request(
      `/api/vendor/integrations/${I_DIRECT}/move-requests`,
      {
        method: 'POST',
        body: JSON.stringify(wrongProduct),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as JsonBody;
    expect(body['error']).toMatchObject({
      code: 'INTEGRATION_MOVE_REQUEST_EXISTS',
      details: { request_id: winner },
    });
    // Nothing of the loser landed: no audit row, no workflow.
    expect(await auditRows(MOVE_REQUEST_ACTION.submitted)).toHaveLength(0);
    expect(await t.db.select().from(workflowInstances)).toHaveLength(0);
  });

  it('a body naming a reason_code is a 400, before the row is read', async () => {
    const res = await submit(uuid(999), { ...wrongProduct, reason_code: 'company_change' });
    expect(res.status).toBe(400);
  });

  it('a note over 2,000 characters is a 400', async () => {
    const res = await submit(I_DIRECT, { ...wrongProduct, note: 'x'.repeat(2001) });
    expect(res.status).toBe(400);
  });

  it('an unknown row, or a row the caller has no endpoint on, is the same 404', async () => {
    expect((await submit(uuid(999), wrongProduct)).status).toBe(404);
    expect((await submit(I_DIRECT, wrongProduct, as(V_OUTSIDER))).status).toBe(404);
  });

  it('a new product equal to an endpoint is the read’s 400', async () => {
    const res = await submit(I_DIRECT, { from_product_id: P_PPF, to_product_id: P_SAGE });
    expect(res.status).toBe(400);
  });
});

describe('the batch', () => {
  it('writes the request, its workflow, its audit row and the owner notice, and purges nothing', async () => {
    const res = await submit(I_DIRECT, wrongProduct);
    const id = res.body['request']['id'] as string;

    const [instance] = await t.db.select().from(workflowInstances);
    expect(instance).toMatchObject({
      workflowType: 'correction_request',
      entityId: id,
      currentState: 'open',
      initiatedBy: SEAT,
    });
    expect((await requestRows())[0]!.workflowId).toBe(instance!.id);
    const [transition] = await t.db.select().from(workflowTransitions);
    expect(transition).toMatchObject({
      workflowId: instance!.id,
      fromState: null,
      toState: 'open',
    });

    const [audit] = await auditRows(MOVE_REQUEST_ACTION.submitted);
    expect(audit).toMatchObject({
      entityType: 'integration_move_request',
      entityId: id,
      vendorId: V_SAGE,
      actorId: SEAT,
    });
    expect(audit!.metadata).toMatchObject({ reasonCode: 'not_owner', integrationId: I_DIRECT });
    // The note stays on the request. The audit row records only that there is one.
    expect(JSON.stringify(audit)).not.toContain(NOTE);

    const notices = await auditRows(NOTIFICATION_SENT_ACTION);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ vendorId: V_PROCORE, entityId: id });
    expect(notices[0]!.metadata).toMatchObject({
      kind: 'integration_move_request',
      notificationId: 'portal-move-request-submitted',
      event: 'submitted',
      requesterName: 'Sage',
    });
    expect(JSON.stringify(notices[0])).not.toContain(NOTE);

    // Nothing public changed: a request purges no tag.
    expect(res.tags).toEqual([]);
  });

  it('tells AECi by the AECi-routed contest email, with the note', async () => {
    await submit(I_DIRECT, wrongProduct);
    expect(sendMoveRequestSubmittedNotification).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendMoveRequestSubmittedNotification).mock.calls[0]![1]).toMatchObject({
      integrationName: 'Procore PF for Sage',
      fromProductName: 'Procore Project Financials',
      toProductName: 'Procore',
      unchangedProductName: 'Sage 300',
      requesterVendorName: 'Sage',
      reasonCode: 'not_owner',
      note: NOTE,
    });
  });

  it('writes no owner notice on a request that is not not_owner', async () => {
    await submit(I_IPAAS, { from_product_id: P_PPF, to_product_id: P_PROCORE }, as(V_PROCORE));
    expect(await auditRows(NOTIFICATION_SENT_ACTION)).toHaveLength(0);
  });

  it('writes no owner notice on an unclaimed row', async () => {
    await t.db.update(integrations).set({ claimedAt: null }).where(eq(integrations.id, I_DIRECT));
    const res = await submit(I_DIRECT, wrongProduct);
    expect(res.status).toBe(201);
    expect(await auditRows(NOTIFICATION_SENT_ACTION)).toHaveLength(0);
  });

  it('a retire that lands between the check and the batch writes nothing', async () => {
    const racing: DbFactory = (env) => {
      const ctx = t.factory(env);
      const batch = ctx.db.batch.bind(ctx.db);
      ctx.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
        await t.run(
          `UPDATE integrations SET retired_at = ?, retired_by = 'owner' WHERE id = ?`,
          CLAIMED_AT,
          I_DIRECT,
        );
        return batch(stmts);
      }) as unknown as typeof ctx.db.batch;
      return ctx;
    };
    const res = await app(AUTH, racing).request(
      `/api/vendor/integrations/${I_DIRECT}/move-requests`,
      {
        method: 'POST',
        body: JSON.stringify(wrongProduct),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as JsonBody)['error']['code']).toBe('INTEGRATION_RETIRED');
    expect(await requestRows()).toHaveLength(0);
  });
});

describe('withdraw', () => {
  it('closes the request, its workflow and writes its audit row, and purges nothing', async () => {
    const id = (await submit(I_DIRECT, wrongProduct)).body['request']['id'] as string;
    const res = await withdraw(id);
    expect(res.status).toBe(200);
    expect(res.body['request']).toMatchObject({ id, status: 'withdrawn' });
    expect(res.tags).toEqual([]);

    const [instance] = await t.db.select().from(workflowInstances);
    expect(instance).toMatchObject({ currentState: 'withdrawn', finalOutcome: 'cancelled' });
    expect(instance!.completedAt).not.toBeNull();
    const transitions = await t.db
      .select()
      .from(workflowTransitions)
      .where(eq(workflowTransitions.toState, 'withdrawn'));
    expect(transitions).toEqual([expect.objectContaining({ fromState: 'open' })]);
    const [audit] = await auditRows(MOVE_REQUEST_ACTION.withdrawn);
    expect(audit).toMatchObject({ entityId: id, vendorId: V_SAGE });

    // A new request may follow.
    expect((await submit(I_DIRECT, wrongProduct)).status).toBe(201);
  });

  it('a request that is no longer open is 409 INTEGRATION_MOVE_REQUEST_NOT_OPEN', async () => {
    const id = (await submit(I_DIRECT, wrongProduct)).body['request']['id'] as string;
    await withdraw(id);
    const res = await withdraw(id);
    expect(res.status).toBe(409);
    expect(res.body['error']['code']).toBe('INTEGRATION_MOVE_REQUEST_NOT_OPEN');
  });

  it('another vendor’s request is the same 404 as an unknown id', async () => {
    const id = (await submit(I_DIRECT, wrongProduct)).body['request']['id'] as string;
    expect((await withdraw(id, as(V_PROCORE))).status).toBe(404);
    expect((await withdraw(uuid(999))).status).toBe(404);
  });
});

describe('Messages: the vendor reads its requests and their state', () => {
  it('lists its own requests, newest first, and never another vendor’s', async () => {
    await submit(I_DIRECT, wrongProduct);
    await submit(I_IPAAS, { from_product_id: P_PPF, to_product_id: P_PROCORE }, as(V_PROCORE));
    const mine = await call('GET', '/api/vendor/move-requests', undefined);
    const { requests } = ListVendorIntegrationMoveRequestsResponseSchema.parse(mine.body);
    expect(requests.map((r) => [r.integration_id, r.status, r.reason_code])).toEqual([
      [I_DIRECT, 'open', 'not_owner'],
    ]);
    const theirs = await call('GET', '/api/vendor/move-requests', undefined, as(V_PROCORE));
    expect(theirs.body['requests']).toHaveLength(1);
    expect(theirs.body['requests'][0]['integration_id']).toBe(I_IPAAS);
  });

  it('the owner’s feed carries the submitted notice, with the two products and no note', async () => {
    await submit(I_DIRECT, wrongProduct);
    const res = await call('GET', '/api/vendor/notifications', undefined, as(V_PROCORE));
    const { notifications } = ListVendorNotificationsResponseSchema.parse(res.body);
    const notice = notifications.find((n) => n.kind === 'integration_move_request');
    expect(notice).toMatchObject({
      event: 'submitted',
      integration_id: I_DIRECT,
      from_product: { id: P_PPF, name: 'Procore Project Financials' },
      to_product: { id: P_PROCORE, name: 'Procore' },
      requester_name: 'Sage',
      reason: null,
      pair_path: '/products/procore-pf/integrations/sage-300',
    });
    expect(JSON.stringify(res.body)).not.toContain(NOTE);
  });

  it('the requester’s feed renders AECi’s decline, with the reason (AECI-2452 writes it)', async () => {
    const request = (await submit(I_DIRECT, wrongProduct)).body['request'];
    const entry = moveRequestDecisionNotice(
      'declined',
      { actorId: null, actorType: 'admin' },
      {
        vendorId: V_SAGE,
        requestId: request['id'],
        integrationId: I_DIRECT,
        anchor: 'integration',
        integrationName: 'Procore PF for Sage',
        fromProduct: { id: P_PPF, name: 'Procore Project Financials', slug: 'procore-pf' },
        toProduct: { id: P_PROCORE, name: 'Procore', slug: 'procore' },
        reason: 'The module is the right product.',
        pairSlugs: ['procore-pf', 'sage-300'],
        source: 'admin',
      },
    );
    expect(entry.metadata).toMatchObject({ notificationId: 'portal-move-request-declined' });
    await auditInsert(t.db, entry);
    const res = await call('GET', '/api/vendor/notifications', undefined);
    const { notifications } = ListVendorNotificationsResponseSchema.parse(res.body);
    expect(notifications.find((n) => n.kind === 'integration_move_request')).toMatchObject({
      event: 'declined',
      reason: 'The module is the right product.',
      requester_name: null,
    });
  });

  it('a moved notice carries no reason', () => {
    const entry = moveRequestDecisionNotice(
      'moved',
      { actorId: null, actorType: 'admin' },
      {
        vendorId: V_SAGE,
        requestId: uuid(1),
        integrationId: I_DIRECT,
        anchor: 'integration',
        integrationName: null,
        fromProduct: { id: P_PPF, name: 'PF', slug: 'procore-pf' },
        toProduct: { id: P_PROCORE, name: 'Procore', slug: 'procore' },
        reason: 'internal words',
        pairSlugs: null,
        source: 'admin',
      },
    );
    expect(entry.metadata).toMatchObject({
      notificationId: 'portal-move-request-moved',
      event: 'moved',
      reason: null,
    });
  });
});

describe('a retire closes the open requests on the row (§4.6.1)', () => {
  it('on a direct row: closed in the retire batch, with its audit row and workflow', async () => {
    const id = (await submit(I_DIRECT, wrongProduct)).body['request']['id'] as string;
    const res = await call('POST', `/api/vendor/integrations/${I_DIRECT}/retire`, undefined, {
      ...AUTH,
      vendorId: V_PROCORE,
    });
    expect(res.status).toBe(200);
    // The retire's own purge, unchanged by the close.
    expect(res.tags).toContain('pair:procore-pf__sage-300');
    const [row] = await requestRows();
    expect(row).toMatchObject({ id, status: 'closed' });
    const [audit] = await auditRows(MOVE_REQUEST_ACTION.closed);
    expect(audit).toMatchObject({ entityId: id, vendorId: V_PROCORE });
    expect(audit!.metadata).toMatchObject({ retiredBy: 'owner', requesterVendorId: V_SAGE });
    const [instance] = await t.db
      .select()
      .from(workflowInstances)
      .where(eq(workflowInstances.entityId, id));
    expect(instance).toMatchObject({ currentState: 'closed', finalOutcome: 'cancelled' });
  });

  it('on a Sync Service pair: the same close', async () => {
    const id = (
      await submit(E_RIVETS, { from_product_id: P_PPF, to_product_id: P_PROCORE }, as(V_SAGE))
    ).body['request']['id'] as string;
    const res = await call('POST', `/api/vendor/integrations/${E_RIVETS}/retire`, undefined, {
      ...AUTH,
      vendorId: V_RIVETS,
    });
    expect(res.status).toBe(200);
    expect(res.tags).toContain('pair:procore-pf__sage-300');
    const rows = await t.db
      .select()
      .from(integrationMoveRequests)
      .where(and(eq(integrationMoveRequests.id, id), eq(integrationMoveRequests.status, 'closed')));
    expect(rows).toHaveLength(1);
  });

  it('a request on another row is untouched', async () => {
    await submit(I_IPAAS, { from_product_id: P_PPF, to_product_id: P_PROCORE }, as(V_PROCORE));
    await call('POST', `/api/vendor/integrations/${I_DIRECT}/retire`, undefined, {
      ...AUTH,
      vendorId: V_PROCORE,
    });
    expect((await requestRows())[0]).toMatchObject({ integrationId: I_IPAAS, status: 'open' });
  });
});

describe('registration', () => {
  it.each([
    ['submit', `/api/vendor/integrations/${I_DIRECT}/move-requests`],
    ['withdraw', `/api/vendor/move-requests/${uuid(1)}/withdraw`],
  ])('the %s asks the write limiter after the vendor guard', async (_name, path) => {
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: false };
      },
    };
    const res = await worker.fetch(
      new Request(`https://api${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
        body: JSON.stringify(wrongProduct),
      }),
      { ENV: 'staging', WRITE_RATE_LIMIT: limiter, TOKEN_RATE_LIMIT: limiter } as unknown as Env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(429);
    expect(keys.length).toBeGreaterThan(0);
    const unauth = await worker.fetch(
      new Request(`https://api${path}`, { method: 'POST' }),
      { ENV: 'staging', WRITE_RATE_LIMIT: limiter } as unknown as Env,
      fakeExecutionContext(),
    );
    expect(unauth.status).toBe(401);
  });

  it('the list read is never rate-limited', async () => {
    const limiter = { limit: vi.fn(async () => ({ success: false })) };
    const res = await worker.fetch(
      new Request('https://api/api/vendor/move-requests', {
        method: 'GET',
        headers: { authorization: 'Bearer test' },
      }),
      { ENV: 'staging', WRITE_RATE_LIMIT: limiter, TOKEN_RATE_LIMIT: limiter } as unknown as Env,
      fakeExecutionContext(),
    );
    expect(res.status).not.toBe(429);
  });
});
