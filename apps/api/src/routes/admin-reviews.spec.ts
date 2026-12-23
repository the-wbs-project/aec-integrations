/**
 * Admin moderation API (AECI-204 / Phase 5.13) on the Drizzle/D1 path (ADR 0016 /
 * AECI-253), against the in-memory D1 harness. Asserts the moderation batch
 * (status + audit + workflow), the post-batch count recompute, and the seam-#2
 * email lookup (injected).
 */

import { WITHDRAWN_REVIEW_REJECTION_REASON, type CachePurgeMessage } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  productVendors,
  products,
  profiles,
  reviewResponses,
  reviewUpdates,
  reviews,
  vendors,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import {
  sendReviewApprovedEmail,
  sendReviewRejectedEmail,
  sendReviewRemovedEmail,
  sendReviewWithdrawnEmail,
  sendVendorReviewPublishedEmail,
} from '../lib/email';
import type { DbFactory } from '../lib/handler-utils';
import { wrappedFactory } from '../test/racing-factory';
import { createListVendorNotificationsHandler } from './vendor-notifications';
import { createProductReviewsListHandler } from './product-reviews';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { stubPosthogIntake } from '../test/posthog-intake';
import { createAdminReviewsListHandler, createModerateReviewHandler } from './admin-reviews';
import { runBatch } from '../db/batch';
import { batchSpy as spyOnBatches, batchesSql } from '../test/batch-spy';

vi.mock('../db/batch', async (importOriginal) =>
  (await import('../test/batch-spy')).spiedBatchModule(await importOriginal()),
);

// The §11.1 reviewer notifications are fire-and-forget; mock them so we can assert
// the right template fires with the product + reason without a real Resend call.
vi.mock('../lib/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/email')>()),
  sendReviewApprovedEmail: vi.fn(() => Promise.resolve('sent')),
  sendReviewRejectedEmail: vi.fn(() => Promise.resolve('sent')),
  // AECI-2331: the removal email.
  sendReviewRemovedEmail: vi.fn(() => Promise.resolve('sent')),
  sendReviewWithdrawnEmail: vi.fn(() => Promise.resolve('sent')),
  // AECI-1180: the owning vendors' notice. Never a real Resend call.
  sendVendorReviewPublishedEmail: vi.fn(() => Promise.resolve('sent')),
}));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = u(900);
const REVIEWER = u(901);

let t: TestDb;
beforeEach(async () => {
  vi.mocked(sendReviewApprovedEmail).mockClear();
  vi.mocked(sendReviewRejectedEmail).mockClear();
  vi.mocked(sendReviewRemovedEmail).mockClear();
  vi.mocked(sendReviewWithdrawnEmail).mockClear();
  vi.mocked(sendVendorReviewPublishedEmail).mockClear();
  t = await makeTestDb();
  await t.db.insert(profiles).values([{ id: ADMIN, role: 'admin' }, { id: REVIEWER }]);
  await t.db
    .insert(products)
    .values({ id: u(1), slug: 'revit', name: 'Revit', promotionStatus: 'promoted' });
});
afterEach(() => t.dispose());

async function seedReview(id: string, status: string, reviewerFirm: string | null = null) {
  await t.db.insert(reviews).values({
    id,
    productId: u(1),
    reviewerId: REVIEWER,
    ratingOverall: 5,
    ratingOnboarding: 4,
    title: 'T',
    body: 'B',
    reviewerFirm,
    status,
  });
}

const base = (id: string, productId: string, reviewerId: string) => ({
  id,
  productId,
  reviewerId,
  ratingOverall: 5,
  ratingOnboarding: 4,
  title: 'T',
  body: 'B',
});

const emails = vi.fn(async () => new Map([[REVIEWER, 'rev@example.com']]));

function listApp() {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', {
      userId: ADMIN,
      email: undefined,
      role: 'admin',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    await next();
  });
  a.get('/api/admin/reviews', createAdminReviewsListHandler(t.factory, emails));
  return a;
}
function moderateApp() {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', {
      userId: ADMIN,
      email: undefined,
      role: 'admin',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    await next();
  });
  a.patch('/api/admin/reviews/:id', createModerateReviewHandler(t.factory, emails));
  return a;
}
const patch = (id: string, body: unknown, env: Env = TEST_ENV) =>
  moderateApp().request(
    `/api/admin/reviews/${id}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    },
    env,
    fakeExecutionContext(),
  );

describe('GET /api/admin/reviews', () => {
  it('lists pending reviews with the reviewer email (seam #2)', async () => {
    await seedReview(u(11), 'pending');
    const res = await listApp().request(
      '/api/admin/reviews?status=pending',
      {},
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      total: number;
      data: Array<{ reviewer_email: string | null }>;
    };
    expect(body.total).toBe(1);
    expect(body.data[0]!.reviewer_email).toBe('rev@example.com');
  });

  it('filters by account_id with status and paging, and names the reviewer id (AECI-1949)', async () => {
    const OTHER = u(77);
    await t.db.insert(profiles).values({ id: OTHER });
    await t.db.insert(products).values([
      { id: u(2), slug: 'p-2', name: 'P2', promotionStatus: 'promoted' },
      { id: u(3), slug: 'p-3', name: 'P3', promotionStatus: 'promoted' },
    ]);
    await seedReview(u(11), 'pending');
    await t.db.insert(reviews).values([
      { ...base(u(12), u(2), REVIEWER), status: 'pending' },
      { ...base(u(13), u(3), REVIEWER), status: 'approved' },
      { ...base(u(14), u(1), OTHER), status: 'pending' },
    ]);
    const get = async (qs: string) =>
      (await (
        await listApp().request(`/api/admin/reviews?${qs}`, {}, TEST_ENV, fakeExecutionContext())
      ).json()) as { total: number; data: Array<{ id: string; reviewer_id: string | null }> };

    const mine = await get(`account_id=${REVIEWER}`);
    expect(mine.total).toBe(2);
    expect(mine.data.map((r) => r.reviewer_id)).toEqual([REVIEWER, REVIEWER]);
    const page2 = await get(`account_id=${REVIEWER}&perPage=1&page=2`);
    expect(page2.total).toBe(2);
    expect(page2.data).toHaveLength(1);
    const approved = await get(`account_id=${REVIEWER}&status=approved`);
    expect(approved.data.map((r) => r.id)).toEqual([u(13)]);
    expect((await get('')).total).toBe(3);
  });

  it('surfaces the reviewer_firm for moderation context (AECI-284)', async () => {
    await seedReview(u(12), 'pending', 'Acme Architects');
    const res = await listApp().request(
      '/api/admin/reviews?status=pending',
      {},
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ reviewer_firm: string | null }> };
    expect(body.data[0]!.reviewer_firm).toBe('Acme Architects');
  });
});

describe('PATCH /api/admin/reviews/:id', () => {
  it('approves: status, audit, workflow, and recomputed product counts', async () => {
    await seedReview(u(11), 'pending');
    const res = await patch(u(11), { action: 'approve' });
    expect(res.status).toBe(200);

    expect((await t.db.select().from(reviews))[0]!.status).toBe('approved');
    // recompute ran post-batch: the product's denormalized review_count = 1.
    expect((await t.db.select().from(products))[0]!.reviewCount).toBe(1);
    expect((await t.db.select().from(auditLog)).some((a) => a.action === 'review.approved')).toBe(
      true,
    );
    const wf = await t.db.select().from(workflowInstances);
    expect(wf[0]!.currentState).toBe('approved');
    expect((await t.db.select().from(workflowTransitions))[0]!.toState).toBe('approved');

    // §11.1: the "now live" email fires to the reviewer with the product details.
    expect(sendReviewApprovedEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        to: 'rev@example.com',
        productName: 'Revit',
        productSlug: 'revit',
      }),
    );
    expect(sendReviewRejectedEmail).not.toHaveBeenCalled();
  });

  it('rejects with a reason', async () => {
    await seedReview(u(11), 'pending');
    const res = await patch(u(11), {
      action: 'reject',
      rejection_reason: 'Spam / not a genuine review.',
    });
    expect(res.status).toBe(200);
    const [row] = await t.db.select().from(reviews);
    expect(row!.status).toBe('rejected');
    expect(row!.rejectionReason).toBe('Spam / not a genuine review.');

    // §11.1: the "was not published" email fires with the moderator's reason.
    expect(sendReviewRejectedEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        to: 'rev@example.com',
        productName: 'Revit',
        reason: 'Spam / not a genuine review.',
      }),
    );
    expect(sendReviewApprovedEmail).not.toHaveBeenCalled();
  });

  it('422s a non-pending review', async () => {
    await seedReview(u(11), 'approved');
    expect((await patch(u(11), { action: 'approve' })).status).toBe(422);
  });

  it('forwards the audit row and the transition in ONE request (AECI-1112)', async () => {
    await seedReview(u(11), 'pending');
    const intake = stubPosthogIntake();
    try {
      const res = await patch(
        u(11),
        { action: 'approve' },
        { ...TEST_ENV, POSTHOG_PROJECT_KEY: 'phc_test' },
      );
      expect(res.status).toBe(200);

      expect(intake.auditRequests()).toHaveLength(1);
      const messages = intake.auditRequests()[0]!.messages;
      expect(messages).toHaveLength(2);
      expect(messages[0]).toBe(`audit review.approved ${u(11)}`);
      expect(messages[1]).toMatch(/^workflow pending→approved /);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('404s an unknown review', async () => {
    expect((await patch(u(999), { action: 'approve' })).status).toBe(404);
  });

  it('keys both decision emails review-decision:{id}, one decision email per review (AECI-1203)', async () => {
    await seedReview(u(11), 'pending');
    await patch(u(11), { action: 'approve' });
    expect(sendReviewApprovedEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        dedupeKey: `review-decision:${u(11)}`,
        entity: { type: 'review', id: u(11) },
      }),
    );

    // The reject template shares the key, so the two can never both reach a reviewer.
    await t.db.delete(reviews);
    await seedReview(u(12), 'pending');
    await patch(u(12), { action: 'reject', rejection_reason: 'Off-topic.' });
    expect(sendReviewRejectedEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        dedupeKey: `review-decision:${u(12)}`,
        entity: { type: 'review', id: u(12) },
      }),
    );
  });

  it('two admins racing: the loser rolls back, answers 409, and sends no email (AECI-1203)', async () => {
    // Both requests pass the pending pre-read. The first batch to arrive waits until
    // the other has committed, so the guarded UPDATE in the late batch matches no row
    // and the real SQLite `changes()` sentinel aborts it.
    await seedReview(u(11), 'pending');
    const original = t.db.$client.exclusive.bind(t.db.$client);
    let releaseFirst!: () => void;
    const firstMayRun = new Promise<void>((resolve) => (releaseFirst = resolve));
    let calls = 0;
    const spy = vi.spyOn(t.db.$client, 'exclusive').mockImplementation((async (
      fn: () => Promise<unknown>,
    ) => {
      calls++;
      if (calls === 1) {
        await firstMayRun;
        return original(fn);
      }
      try {
        return await original(fn);
      } finally {
        releaseFirst();
      }
    }) as never);

    const [approve, reject] = await Promise.all([
      patch(u(11), { action: 'approve' }),
      patch(u(11), { action: 'reject', rejection_reason: 'Spam / not a genuine review.' }),
    ]);
    spy.mockRestore();

    const statuses = [approve.status, reject.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = approve.status === 409 ? approve : reject;
    expect(((await loser.json()) as { error: { code: string } }).error.code).toBe(
      'REVIEW_ALREADY_MODERATED',
    );

    // One decision email, one audit row, one transition: the loser wrote nothing.
    const decisionEmails =
      vi.mocked(sendReviewApprovedEmail).mock.calls.length +
      vi.mocked(sendReviewRejectedEmail).mock.calls.length;
    expect(decisionEmails).toBe(1);
    const audits = (await t.db.select().from(auditLog)).filter((a) =>
      a.action.startsWith('review.'),
    );
    expect(audits).toHaveLength(1);
    expect(await t.db.select().from(workflowTransitions)).toHaveLength(1);
    const [row] = await t.db.select().from(reviews);
    expect(row!.status).toBe(approve.status === 200 ? 'approved' : 'rejected');
  });
});

describe('PATCH /api/admin/reviews/:id — cache-purge enqueue (WC-5 / AECI-319)', () => {
  /** PATCH with a mock `CACHE_PURGE_QUEUE` producer binding; drains the post-commit
   *  `waitUntil` tasks so the enqueue is observable. */
  async function patchWithQueue(
    id: string,
    body: unknown,
    send = vi.fn().mockResolvedValue(undefined),
  ) {
    const env: Env = {
      ...TEST_ENV,
      CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
    };
    const execCtx = fakeExecutionContext();
    const res = await moderateApp().request(
      `/api/admin/reviews/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      },
      env,
      execCtx,
    );
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    return { res, send };
  }

  it('enqueues product:<slug> with source:moderation on approve', async () => {
    await seedReview(u(11), 'pending');
    const { res, send } = await patchWithQueue(u(11), { action: 'approve' });
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0] as CachePurgeMessage).toEqual({
      tags: ['product:revit'],
      source: 'moderation',
    });
  });

  it('does not enqueue on reject (the product-page aggregate is unchanged)', async () => {
    await seedReview(u(12), 'pending');
    const { res, send } = await patchWithQueue(u(12), {
      action: 'reject',
      rejection_reason: 'Spam / not a genuine review.',
    });
    expect(res.status).toBe(200);
    expect(send).not.toHaveBeenCalled();
  });

  it('still 200s when the queue binding is absent (graceful no-op)', async () => {
    await seedReview(u(13), 'pending');
    // Default TEST_ENV carries no CACHE_PURGE_QUEUE, so the purge is simply skipped.
    expect((await patch(u(13), { action: 'approve' })).status).toBe(200);
  });
});

describe('PATCH /api/admin/reviews/:id — owning-vendor notifications (AECI-1180 / §11c.12)', () => {
  const PRIMARY = u(201);
  const CO_OWNER = u(202);
  const STRANGER = u(203);
  const SEAT_PRIMARY = u(301);
  const SEAT_CO = u(302);
  const SEAT_STRANGER = u(303);

  beforeEach(async () => {
    await t.db.insert(vendors).values([
      { id: PRIMARY, slug: 'autodesk', companyName: 'Autodesk' },
      { id: CO_OWNER, slug: 'bentley', companyName: 'Bentley' },
      { id: STRANGER, slug: 'trimble', companyName: 'Trimble' },
    ]);
    await t.db.insert(productVendors).values([
      { productId: u(1), vendorId: PRIMARY, isPrimary: true },
      { productId: u(1), vendorId: CO_OWNER, isPrimary: false },
    ]);
    await t.db.insert(profiles).values([
      { id: SEAT_PRIMARY, role: 'vendor_admin', vendorId: PRIMARY },
      { id: SEAT_CO, role: 'vendor_admin', vendorId: CO_OWNER },
      { id: SEAT_STRANGER, role: 'vendor_admin', vendorId: STRANGER },
    ]);
  });

  /** Every id resolves, so a seat that is not emailed was never asked for. */
  const anyEmails = vi.fn(
    async (_env: Env, ids: readonly string[]) =>
      new Map(ids.map((id) => [id, `${id.slice(-3)}@example.test`])),
  );

  async function moderate(id: string, body: unknown, factory: DbFactory = t.factory) {
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', {
        userId: ADMIN,
        email: undefined,
        role: 'admin',
        vendorId: null,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    });
    a.patch('/api/admin/reviews/:id', createModerateReviewHandler(factory, anyEmails));
    const execCtx = fakeExecutionContext();
    const res = await a.request(
      `/api/admin/reviews/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      execCtx,
    );
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    return res;
  }

  const feedRows = async () =>
    (await t.db.select().from(auditLog)).filter((r) => r.action === 'notification.sent');

  it('approve writes one feed row per owning vendor, primary or not, and none to a non-owner', async () => {
    await seedReview(u(11), 'pending');
    expect((await moderate(u(11), { action: 'approve' })).status).toBe(200);

    const feed = await feedRows();
    expect(feed).toHaveLength(2);
    const byVendor = new Map(
      feed.map((r) => [(r.metadata as { vendorId: string }).vendorId, r] as const),
    );
    expect([...byVendor.keys()].sort()).toEqual([PRIMARY, CO_OWNER].sort());
    expect(byVendor.has(STRANGER)).toBe(false);
    expect(byVendor.get(CO_OWNER)).toMatchObject({
      actorId: ADMIN,
      entityType: 'review',
      entityId: u(11),
      metadata: {
        kind: 'review',
        vendorId: CO_OWNER,
        reviewId: u(11),
        productId: u(1),
        product: { slug: 'revit', name: 'Revit' },
        reviewTitle: 'T',
      },
    });
  });

  it('writes the feed rows in the approve batch itself', async () => {
    await seedReview(u(11), 'pending');
    let batches = 0;
    let rowsBefore = -1;
    const spying = wrappedFactory(t.factory, async (_attempt, run) => {
      batches += 1;
      rowsBefore = (await t.db.select().from(auditLog)).length;
      return run();
    });
    expect((await moderate(u(11), { action: 'approve' }, spying)).status).toBe(200);
    expect(batches).toBe(1);
    expect(rowsBefore).toBe(0);
    // review.approved and the two feed rows, all from that one batch.
    expect((await t.db.select().from(auditLog)).map((r) => r.action).sort()).toEqual([
      'notification.sent',
      'notification.sent',
      'review.approved',
    ]);
  });

  it('a failed approve batch leaves no feed row and sends no email', async () => {
    await seedReview(u(11), 'pending');
    const failing = wrappedFactory(t.factory, async () => {
      throw new Error('D1 down');
    });
    expect((await moderate(u(11), { action: 'approve' }, failing)).status).toBe(500);
    expect(await feedRows()).toEqual([]);
    expect((await t.db.select().from(reviews))[0]!.status).toBe('pending');
    expect(sendVendorReviewPublishedEmail).not.toHaveBeenCalled();
  });

  it('reject writes no feed row and emails no vendor', async () => {
    await seedReview(u(11), 'pending');
    const res = await moderate(u(11), {
      action: 'reject',
      rejection_reason: 'Spam / not a genuine review.',
    });
    expect(res.status).toBe(200);
    expect(await feedRows()).toEqual([]);
    expect(sendVendorReviewPublishedEmail).not.toHaveBeenCalled();
  });

  it('emails each owner’s seat post-commit, never a non-owner’s', async () => {
    await seedReview(u(11), 'pending');
    await moderate(u(11), { action: 'approve' });
    const sent = vi.mocked(sendVendorReviewPublishedEmail).mock.calls.map((c) => c[1]);
    expect(sent.map((s) => s.to).sort()).toEqual(['301@example.test', '302@example.test']);
    expect(sent.find((s) => s.to === '302@example.test')).toMatchObject({
      vendorSlug: 'bentley',
      productName: 'Revit',
      productSlug: 'revit',
      title: 'T',
      ratingOverall: 5,
      ratingOnboarding: 4,
    });
    // The reviewer's own email still fires beside it.
    expect(sendReviewApprovedEmail).toHaveBeenCalledTimes(1);
  });

  it('a failing owner email never changes the moderation response', async () => {
    await seedReview(u(11), 'pending');
    vi.mocked(sendVendorReviewPublishedEmail).mockRejectedValueOnce(new Error('Resend down'));
    const res = await moderate(u(11), { action: 'approve' });
    expect(res.status).toBe(200);
    expect(await feedRows()).toHaveLength(2);
  });

  it('each owner reads its own row on GET /api/vendor/notifications, a non-owner reads none', async () => {
    await seedReview(u(11), 'pending');
    await moderate(u(11), { action: 'approve' });

    const read = async (vendorId: string) => {
      const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
      a.onError(errorHandler());
      a.use('*', async (c, next) => {
        c.set('auth', {
          userId: SEAT_PRIMARY,
          email: undefined,
          role: 'vendor_admin',
          vendorId,
          entitlementTier: 'unclaimed',
          entitlement: null,
        });
        await next();
      });
      a.get('/api/vendor/notifications', createListVendorNotificationsHandler(t.factory));
      const res = await a.request(
        '/api/vendor/notifications',
        {},
        TEST_ENV,
        fakeExecutionContext(),
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { notifications: unknown[] }).notifications;
    };

    const expected = {
      kind: 'review',
      id: expect.any(String),
      event: 'published',
      review_id: u(11),
      product: { slug: 'revit', name: 'Revit' },
      review_title: 'T',
      created_at: expect.any(String),
    };
    // Free (unclaimed) owners are told too: the notice is not plan-gated.
    expect(await read(PRIMARY)).toEqual([expected]);
    expect(await read(CO_OWNER)).toEqual([expected]);
    expect(await read(STRANGER)).toEqual([]);
  });
});

describe('PATCH /api/admin/reviews/:id — remove a published review (AECI-1643)', () => {
  const VENDOR = u(210);

  async function patchWithQueue(id: string, body: unknown) {
    const send = vi.fn().mockResolvedValue(undefined);
    const env: Env = {
      ...TEST_ENV,
      CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
    };
    const execCtx = fakeExecutionContext();
    const res = await moderateApp().request(
      `/api/admin/reviews/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      },
      env,
      execCtx,
    );
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    return { res, send };
  }

  /** Approve through the real handler, so the workflow instance and the counts
   *  look exactly as production leaves them. */
  async function seedApproved(id: string) {
    await seedReview(id, 'pending');
    expect((await patch(id, { action: 'approve' })).status).toBe(200);
    vi.mocked(sendReviewApprovedEmail).mockClear();
    vi.mocked(sendVendorReviewPublishedEmail).mockClear();
  }

  it('removes: status, stamp, reason, audit + transition in the batch, recompute, purge, the removal email', async () => {
    await seedApproved(u(11));
    expect((await t.db.select().from(products))[0]!.reviewCount).toBe(1);
    const approvedRow = (await t.db.select().from(reviews))[0]!;

    const { res, send } = await patchWithQueue(u(11), {
      action: 'remove',
      rejection_reason: '  Breaches the conflict-of-interest rule.  ',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      review: { status: string; removal_reason: string; removed_at: string };
      repeat_offender: unknown;
    };
    expect(body.review.status).toBe('removed');
    expect(body.review.removal_reason).toBe('Breaches the conflict-of-interest rule.');
    expect(body.repeat_offender).toBeNull();

    const [row] = await t.db.select().from(reviews);
    expect(row!.status).toBe('removed');
    expect(row!.removalReason).toBe('Breaches the conflict-of-interest rule.');
    expect(row!.removedAt).toBe(body.review.removed_at);
    // The approve stamp is kept; the removal has its own.
    expect(row!.moderatedAt).toBe(approvedRow.moderatedAt);
    expect(row!.moderatedBy).toBe(ADMIN);
    expect(row!.rejectionReason).toBeNull();

    const audit = (await t.db.select().from(auditLog)).find((a) => a.action === 'review.removed');
    expect(audit).toMatchObject({
      actorId: ADMIN,
      entityType: 'review',
      entityId: u(11),
      metadata: {
        source: 'admin-moderation',
        product_id: u(1),
        removal_reason: 'Breaches the conflict-of-interest rule.',
      },
    });
    const [wf] = await t.db.select().from(workflowInstances);
    expect(wf!.currentState).toBe('removed');
    expect(wf!.finalOutcome).toBe('approved');
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions.map((tr) => [tr.fromState, tr.toState])).toEqual([
      ['pending', 'approved'],
      ['approved', 'removed'],
    ]);

    // The review stops counting.
    const [product] = await t.db.select().from(products);
    expect(product!.reviewCount).toBe(0);
    expect(product!.ratingOverallAvg).toBeNull();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0] as CachePurgeMessage).toEqual({
      tags: ['product:revit'],
      source: 'moderation',
    });
    expect(sendReviewApprovedEmail).not.toHaveBeenCalled();
    expect(sendReviewRejectedEmail).not.toHaveBeenCalled();
    expect(sendVendorReviewPublishedEmail).not.toHaveBeenCalled();
    // AECI-2331: the reviewer gets the trimmed reason, on the review's own removal key.
    expect(sendReviewRemovedEmail).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendReviewRemovedEmail).mock.calls[0]![1]).toEqual({
      to: 'rev@example.com',
      productName: 'Revit',
      reviewTitle: 'T',
      reason: 'Breaches the conflict-of-interest rule.',
      dedupeKey: `review-removed:${u(11)}`,
      entity: { type: 'review', id: u(11) },
    });
  });

  it('skips the email, without an error, when the reviewer account is deleted', async () => {
    await seedApproved(u(11));
    await t.db.update(reviews).set({ reviewerId: null });
    const { res } = await patchWithQueue(u(11), { action: 'remove', rejection_reason: 'Breach.' });
    expect(res.status).toBe(200);
    expect((await t.db.select().from(reviews))[0]!.status).toBe('removed');
    expect(vi.mocked(sendReviewRemovedEmail).mock.calls[0]![1].to).toBeUndefined();
  });

  it('skips the email, without an error, when the reviewer has no address on file', async () => {
    await seedApproved(u(11));
    emails.mockResolvedValueOnce(new Map());
    const { res } = await patchWithQueue(u(11), { action: 'remove', rejection_reason: 'Breach.' });
    expect(res.status).toBe(200);
    expect((await t.db.select().from(reviews))[0]!.status).toBe('removed');
    expect(vi.mocked(sendReviewRemovedEmail).mock.calls[0]![1].to).toBeUndefined();
  });

  it('a failed send does not undo the removal', async () => {
    await seedApproved(u(11));
    vi.mocked(sendReviewRemovedEmail).mockRejectedValueOnce(new Error('Resend down'));
    const execCtx = fakeExecutionContext();
    const res = await moderateApp().request(
      `/api/admin/reviews/${u(11)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ action: 'remove', rejection_reason: 'Breach.' }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      execCtx,
    );
    expect(res.status).toBe(200);
    await Promise.allSettled(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    expect((await t.db.select().from(reviews))[0]!.status).toBe('removed');
    expect(
      (await t.db.select().from(auditLog)).filter((a) => a.action === 'review.removed'),
    ).toHaveLength(1);
  });

  it('writes the audit row and the transition in the SAME batch as the update', async () => {
    await seedApproved(u(11));
    const spy = spyOnBatches(runBatch);
    const spying = t.factory;
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', {
        userId: ADMIN,
        email: undefined,
        role: 'admin',
        vendorId: null,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    });
    a.patch('/api/admin/reviews/:id', createModerateReviewHandler(spying, emails));
    const res = await a.request(
      `/api/admin/reviews/${u(11)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ action: 'remove', rejection_reason: 'Breach.' }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    const batches = batchesSql(spy);
    expect(batches).toHaveLength(1);
    const [batch] = batches;
    expect(batch![0]).toMatch(/^update "reviews"/);
    expect(batch![1]).toMatch(/changes\(\)/);
    expect(batch!.some((q) => /^insert into "audit_log"/.test(q))).toBe(true);
    expect(batch!.some((q) => /^update "workflow_instances"/.test(q))).toBe(true);
    expect(batch!.some((q) => /^insert into "workflow_transitions"/.test(q))).toBe(true);
  });

  it('requires a reason', async () => {
    await seedApproved(u(11));
    for (const body of [{ action: 'remove' }, { action: 'remove', rejection_reason: '   ' }]) {
      const res = await patch(u(11), body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_FAILED',
      );
    }
    expect((await t.db.select().from(reviews))[0]!.status).toBe('approved');
  });

  it('422s a remove on a pending review, and an approve or reject on an approved one', async () => {
    await seedReview(u(11), 'pending');
    const remove = await patch(u(11), { action: 'remove', rejection_reason: 'Breach.' });
    expect(remove.status).toBe(422);
    expect(((await remove.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_STATE_TRANSITION',
    );

    await t.db.delete(reviews);
    await seedApproved(u(12));
    expect((await patch(u(12), { action: 'approve' })).status).toBe(422);
    expect((await patch(u(12), { action: 'reject', rejection_reason: 'x' })).status).toBe(422);
  });

  it('a removed review is final', async () => {
    await seedApproved(u(11));
    expect((await patch(u(11), { action: 'remove', rejection_reason: 'Breach.' })).status).toBe(
      200,
    );
    for (const body of [
      { action: 'approve' },
      { action: 'reject', rejection_reason: 'x' },
      { action: 'remove', rejection_reason: 'again' },
    ]) {
      expect((await patch(u(11), body)).status).toBe(422);
    }
  });

  it('two admins removing at once: the loser rolls back and answers 409', async () => {
    await seedApproved(u(11));
    const original = t.db.$client.exclusive.bind(t.db.$client);
    let releaseFirst!: () => void;
    const firstMayRun = new Promise<void>((resolve) => (releaseFirst = resolve));
    let calls = 0;
    const spy = vi.spyOn(t.db.$client, 'exclusive').mockImplementation((async (
      fn: () => Promise<unknown>,
    ) => {
      calls++;
      if (calls === 1) {
        await firstMayRun;
        return original(fn);
      }
      try {
        return await original(fn);
      } finally {
        releaseFirst();
      }
    }) as never);

    const results = await Promise.all([
      patch(u(11), { action: 'remove', rejection_reason: 'First.' }),
      patch(u(11), { action: 'remove', rejection_reason: 'Second.' }),
    ]);
    spy.mockRestore();

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(((await loser.json()) as { error: { code: string } }).error.code).toBe(
      'REVIEW_ALREADY_MODERATED',
    );
    const removals = (await t.db.select().from(auditLog)).filter(
      (a) => a.action === 'review.removed',
    );
    expect(removals).toHaveLength(1);
    expect(await t.db.select().from(workflowTransitions)).toHaveLength(2);
    // AECI-2331: only the winner emails the reviewer.
    expect(sendReviewRemovedEmail).toHaveBeenCalledTimes(1);
  });

  it('a review with no workflow instance gets a closed one in state removed', async () => {
    await seedReview(u(11), 'approved');
    expect((await patch(u(11), { action: 'remove', rejection_reason: 'Breach.' })).status).toBe(
      200,
    );
    const [wf] = await t.db.select().from(workflowInstances);
    expect(wf).toMatchObject({
      workflowType: 'review_moderation',
      entityId: u(11),
      currentState: 'removed',
      finalOutcome: null,
    });
    expect(wf!.completedAt).not.toBeNull();
  });

  it('takes the review, its reply and its update off GET /api/products/:slug/reviews', async () => {
    await seedApproved(u(11));
    await t.db.insert(vendors).values({ id: VENDOR, slug: 'autodesk', companyName: 'Autodesk' });
    await t.db
      .insert(productVendors)
      .values({ productId: u(1), vendorId: VENDOR, isPrimary: true });
    const now = '2026-11-09T00:00:00.000Z';
    await t.db.insert(reviewResponses).values({
      id: u(400),
      reviewId: u(11),
      vendorId: VENDOR,
      body: 'Thanks for the review.',
      status: 'published',
      publishedAt: now,
    });
    await t.db.insert(reviewUpdates).values({
      id: u(401),
      reviewId: u(11),
      body: 'Six months on.',
      status: 'approved',
      publishedAt: now,
    });

    const read = async () => {
      const a = new Hono<{ Bindings: Env }>();
      a.onError(errorHandler());
      a.get('/api/products/:slug/reviews', createProductReviewsListHandler(t.factory));
      const res = await a.request(
        '/api/products/revit/reviews',
        {},
        TEST_ENV,
        fakeExecutionContext(),
      );
      expect(res.status).toBe(200);
      return JSON.stringify(await res.json());
    };
    const before = await read();
    expect(before).toContain(u(11));
    expect(before).toContain('Thanks for the review.');
    expect(before).toContain('Six months on.');

    expect((await patch(u(11), { action: 'remove', rejection_reason: 'Breach.' })).status).toBe(
      200,
    );
    const after = await read();
    expect(after).not.toContain(u(11));
    expect(after).not.toContain('Thanks for the review.');
    expect(after).not.toContain('Six months on.');
    // The children are hidden, not deleted.
    expect(await t.db.select().from(reviewResponses)).toHaveLength(1);
    expect(await t.db.select().from(reviewUpdates)).toHaveLength(1);
  });

  it('lists removed reviews under ?status=removed with the date and reason', async () => {
    await seedApproved(u(11));
    await patch(u(11), { action: 'remove', rejection_reason: 'Breach.' });
    const res = await listApp().request(
      '/api/admin/reviews?status=removed',
      {},
      TEST_ENV,
      fakeExecutionContext(),
    );
    const body = (await res.json()) as {
      total: number;
      data: Array<{ id: string; removal_reason: string; removed_at: string | null }>;
    };
    expect(body.total).toBe(1);
    expect(body.data[0]).toMatchObject({ id: u(11), removal_reason: 'Breach.' });
    expect(body.data[0]!.removed_at).not.toBeNull();
  });
});

describe('PATCH /api/admin/reviews/:id — a banned reviewer (AECI-2232)', () => {
  const ban = () =>
    t.db
      .update(profiles)
      .set({ bannedAt: '2026-12-01T00:00:00.000Z' })
      .where(eq(profiles.id, REVIEWER));

  it('refuses the approve with 409 AUTHOR_BANNED and writes nothing', async () => {
    await seedReview(u(11), 'pending');
    await ban();
    const res = await patch(u(11), { action: 'approve' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('AUTHOR_BANNED');
    expect((await t.db.select().from(reviews))[0]!.status).toBe('pending');
    expect(
      (await t.db.select().from(auditLog)).filter((a) => a.action.startsWith('review.')),
    ).toHaveLength(0);
    expect(sendReviewApprovedEmail).not.toHaveBeenCalled();
  });

  it('still lets the review be rejected', async () => {
    await seedReview(u(11), 'pending');
    await ban();
    const res = await patch(u(11), {
      action: 'reject',
      rejection_reason: 'Spam / not a genuine review.',
    });
    expect(res.status).toBe(200);
    expect((await t.db.select().from(reviews))[0]!.status).toBe('rejected');
  });

  it('a ban that commits after the pre-read still stops the approve', async () => {
    await seedReview(u(11), 'pending');
    const original = t.db.$client.exclusive.bind(t.db.$client);
    const spy = vi.spyOn(t.db.$client, 'exclusive').mockImplementation((async (
      fn: () => Promise<unknown>,
    ) => {
      await ban();
      return original(fn);
    }) as never);
    const res = await patch(u(11), { action: 'approve' });
    spy.mockRestore();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('AUTHOR_BANNED');
    expect((await t.db.select().from(reviews))[0]!.status).toBe('pending');
    expect(sendReviewApprovedEmail).not.toHaveBeenCalled();
  });

  it('flags the banned reviewer on the queue', async () => {
    await seedReview(u(11), 'pending');
    await ban();
    const res = await listApp().request(
      '/api/admin/reviews?status=pending',
      {},
      TEST_ENV,
      fakeExecutionContext(),
    );
    const body = (await res.json()) as { data: Array<{ author_banned?: boolean }> };
    expect(body.data[0]!.author_banned).toBe(true);
  });
});

describe("PATCH /api/admin/reviews/:id — withdraw at the reviewer's request (AECI-2339)", () => {
  const VENDOR = u(220);
  const UNCLAIMED_NEIGHBOUR = u(221);

  async function withdraw(id: string, note = 'Support ticket 4127') {
    const send = vi.fn().mockResolvedValue(undefined);
    const env: Env = {
      ...TEST_ENV,
      CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'],
    };
    const execCtx = fakeExecutionContext();
    const res = await moderateApp().request(
      `/api/admin/reviews/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ action: 'withdraw', rejection_reason: note }),
        headers: { 'content-type': 'application/json' },
      },
      env,
      execCtx,
    );
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
    return { res, send };
  }

  async function seedApproved(id: string) {
    await seedReview(id, 'pending');
    expect((await patch(id, { action: 'approve' })).status).toBe(200);
    vi.mocked(sendReviewApprovedEmail).mockClear();
    vi.mocked(sendVendorReviewPublishedEmail).mockClear();
  }

  async function seedOwner() {
    await t.db.insert(vendors).values([
      { id: VENDOR, slug: 'autodesk', companyName: 'Autodesk' },
      { id: UNCLAIMED_NEIGHBOUR, slug: 'other', companyName: 'Other' },
    ]);
    await t.db
      .insert(productVendors)
      .values({ productId: u(1), vendorId: VENDOR, isPrimary: true });
  }

  const withdrawnFeedRows = async () =>
    (await t.db.select().from(auditLog)).filter(
      (a) =>
        a.action === 'notification.sent' &&
        (a.metadata as { notificationId?: string } | null)?.notificationId ===
          'portal-review-withdrawn',
    );

  it('withdraws a published review: own status and stamp, audit, counts, purge, vendor row, confirmation email', async () => {
    await seedOwner();
    await seedApproved(u(11));
    expect((await t.db.select().from(products))[0]!.reviewCount).toBe(1);

    const { res, send } = await withdraw(u(11), '  Support ticket 4127  ');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      review: { status: string; withdrawal_note: string; withdrawn_at: string };
    };
    expect(body.review.status).toBe('withdrawn');
    expect(body.review.withdrawal_note).toBe('Support ticket 4127');

    const [row] = await t.db.select().from(reviews);
    expect(row).toMatchObject({
      status: 'withdrawn',
      withdrawnAt: body.review.withdrawn_at,
      withdrawalNote: 'Support ticket 4127',
      // A withdrawal is not a removal: the removal columns stay empty.
      removedAt: null,
      removalReason: null,
    });

    const actions = (await t.db.select().from(auditLog)).map((a) => a.action);
    expect(actions).toContain('review.withdrawn');
    expect(actions).not.toContain('review.removed');
    const audit = (await t.db.select().from(auditLog)).find((a) => a.action === 'review.withdrawn');
    expect(audit!.metadata).toEqual({
      source: 'admin-moderation',
      product_id: u(1),
      from_status: 'approved',
      withdrawal_note: 'Support ticket 4127',
    });
    const [wf] = await t.db.select().from(workflowInstances);
    expect(wf).toMatchObject({ currentState: 'withdrawn', finalOutcome: 'approved' });
    expect(
      (await t.db.select().from(workflowTransitions)).map((tr) => [tr.fromState, tr.toState]),
    ).toEqual([
      ['pending', 'approved'],
      ['approved', 'withdrawn'],
    ]);

    const [product] = await t.db.select().from(products);
    expect(product!.reviewCount).toBe(0);
    expect(product!.ratingOverallAvg).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0] as CachePurgeMessage).toEqual({
      tags: ['product:revit'],
      source: 'moderation',
    });

    // One feed row, to the company that claimed the product, none to anyone else.
    const feed = await withdrawnFeedRows();
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ vendorId: VENDOR, entityType: 'review', entityId: u(11) });
    expect(feed[0]!.metadata).toMatchObject({ kind: 'review', event: 'withdrawn' });

    expect(sendReviewRemovedEmail).not.toHaveBeenCalled();
    expect(sendReviewWithdrawnEmail).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendReviewWithdrawnEmail).mock.calls[0]![1]).toEqual({
      to: 'rev@example.com',
      productName: 'Revit',
      reviewTitle: 'T',
      wasPublished: true,
      dedupeKey: `review-withdrawn:${u(11)}`,
      entity: { type: 'review', id: u(11) },
    });
  });

  it('withdraws a review still in moderation: no recompute, no purge, no vendor row', async () => {
    await seedOwner();
    await seedReview(u(11), 'pending');
    // The submit route opens the instance; mirror it so the close is exercised.
    await t.db.insert(workflowInstances).values({
      id: u(500),
      workflowType: 'review_moderation',
      entityId: u(11),
      currentState: 'pending',
    });
    const { res, send } = await withdraw(u(11));
    expect(res.status).toBe(200);
    expect((await t.db.select().from(reviews))[0]!.status).toBe('withdrawn');
    expect(send).not.toHaveBeenCalled();
    expect(await withdrawnFeedRows()).toHaveLength(0);
    const [wf] = await t.db.select().from(workflowInstances);
    expect(wf).toMatchObject({ currentState: 'withdrawn', finalOutcome: 'cancelled' });
    expect(wf!.completedAt).not.toBeNull();
    expect(vi.mocked(sendReviewWithdrawnEmail).mock.calls[0]![1].wasPublished).toBe(false);
  });

  it('writes the audit row, the transition and the vendor row in the SAME batch as the update', async () => {
    await seedOwner();
    await seedApproved(u(11));
    const spy = spyOnBatches(runBatch);
    const spying = t.factory;
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', {
        userId: ADMIN,
        email: undefined,
        role: 'admin',
        vendorId: null,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    });
    a.patch('/api/admin/reviews/:id', createModerateReviewHandler(spying, emails));
    const res = await a.request(
      `/api/admin/reviews/${u(11)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ action: 'withdraw', rejection_reason: 'Ticket 1' }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    const batches = batchesSql(spy);
    expect(batches).toHaveLength(1);
    const [batch] = batches;
    expect(batch![0]).toMatch(/^update "reviews"/);
    expect(batch![1]).toMatch(/changes\(\)/);
    // The withdraw audit row plus the one vendor feed row.
    expect(batch!.filter((q) => /^insert into "audit_log"/.test(q))).toHaveLength(2);
    expect(batch!.some((q) => /^update "workflow_instances"/.test(q))).toBe(true);
    expect(batch!.some((q) => /^insert into "workflow_transitions"/.test(q))).toBe(true);
    // The counts commit with the withdrawal, last, after the no-pending guard.
    expect(batch!.at(-1)).toMatch(/^update "products"/);
    expect(batch!.at(-2)).toMatch(/review-children-pending/);
  });

  it('a failed batch leaves the review published, sends nothing and purges nothing', async () => {
    await seedOwner();
    await seedApproved(u(11));
    const failing = wrappedFactory(t.factory, async () => {
      throw new Error('D1_ERROR: storage reset');
    });
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', {
        userId: ADMIN,
        email: undefined,
        role: 'admin',
        vendorId: null,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    });
    a.patch('/api/admin/reviews/:id', createModerateReviewHandler(failing, emails));
    const send = vi.fn();
    const res = await a.request(
      `/api/admin/reviews/${u(11)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ action: 'withdraw', rejection_reason: 'Ticket 1' }),
        headers: { 'content-type': 'application/json' },
      },
      { ...TEST_ENV, CACHE_PURGE_QUEUE: { send } as unknown as Env['CACHE_PURGE_QUEUE'] },
      fakeExecutionContext(),
    );
    expect(res.status).toBe(500);
    expect((await t.db.select().from(reviews))[0]!.status).toBe('approved');
    expect((await t.db.select().from(products))[0]!.reviewCount).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(sendReviewWithdrawnEmail).not.toHaveBeenCalled();
    // A retry then works: nothing was half-done.
    expect((await withdraw(u(11))).res.status).toBe(200);
  });

  it("rejects the review's pending update and pending reply in the same batch", async () => {
    await seedOwner();
    await seedApproved(u(11));
    const now = '2026-12-03T00:00:00.000Z';
    await t.db.insert(reviewUpdates).values({
      id: u(410),
      reviewId: u(11),
      body: 'Pending update.',
      status: 'pending',
    });
    await t.db.insert(reviewResponses).values({
      id: u(411),
      reviewId: u(11),
      vendorId: VENDOR,
      body: 'Pending reply.',
      status: 'pending',
      updatedAt: now,
    });

    expect((await withdraw(u(11))).res.status).toBe(200);

    const [update] = await t.db.select().from(reviewUpdates);
    expect(update).toMatchObject({
      status: 'rejected',
      rejectionReason: WITHDRAWN_REVIEW_REJECTION_REASON,
    });
    const [reply] = await t.db.select().from(reviewResponses);
    expect(reply).toMatchObject({
      status: 'rejected',
      rejectionReason: WITHDRAWN_REVIEW_REJECTION_REASON,
    });
    const audits = await t.db.select().from(auditLog);
    expect(audits.map((x) => x.action)).toEqual(
      expect.arrayContaining(['review_update.rejected', 'review_response.rejected']),
    );
    // The reply's vendor is told it was declined, with the stored reason.
    const replyNotice = audits.find(
      (x) =>
        x.action === 'notification.sent' &&
        (x.metadata as { kind?: string } | null)?.kind === 'review_response',
    );
    expect(replyNotice!.metadata).toMatchObject({
      event: 'rejected',
      reason: WITHDRAWN_REVIEW_REJECTION_REASON,
    });
  });

  it('a pending update that lands after the read aborts the withdrawal with 409', async () => {
    await seedOwner();
    await seedApproved(u(11));
    const racing = wrappedFactory(t.factory, async (_attempt, run) => {
      await t.db.insert(reviewUpdates).values({
        id: u(412),
        reviewId: u(11),
        body: 'Late update.',
        status: 'pending',
      });
      return run();
    });
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', {
        userId: ADMIN,
        email: undefined,
        role: 'admin',
        vendorId: null,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    });
    a.patch('/api/admin/reviews/:id', createModerateReviewHandler(racing, emails));
    const res = await a.request(
      `/api/admin/reviews/${u(11)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ action: 'withdraw', rejection_reason: 'Ticket 1' }),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect((await t.db.select().from(reviews))[0]!.status).toBe('approved');
    expect((await t.db.select().from(reviewUpdates))[0]!.status).toBe('pending');
    expect(sendReviewWithdrawnEmail).not.toHaveBeenCalled();
  });

  it('requires a note', async () => {
    await seedApproved(u(11));
    for (const body of [{ action: 'withdraw' }, { action: 'withdraw', rejection_reason: '  ' }]) {
      expect((await patch(u(11), body)).status).toBe(400);
    }
    expect((await t.db.select().from(reviews))[0]!.status).toBe('approved');
  });

  it('refuses a rejected, removed or withdrawn review, and a withdrawn review is final', async () => {
    await seedReview(u(11), 'rejected');
    expect((await withdraw(u(11))).res.status).toBe(422);

    // One review per reviewer and product, so clear the slot between cases.
    await t.db.delete(reviews);
    await seedApproved(u(12));
    expect((await patch(u(12), { action: 'remove', rejection_reason: 'Breach.' })).status).toBe(
      200,
    );
    expect((await withdraw(u(12))).res.status).toBe(422);

    await t.db.delete(reviews);
    await seedApproved(u(13));
    expect((await withdraw(u(13))).res.status).toBe(200);
    for (const body of [
      { action: 'approve' },
      { action: 'reject', rejection_reason: 'x' },
      { action: 'remove', rejection_reason: 'x' },
      { action: 'withdraw', rejection_reason: 'again' },
    ]) {
      const res = await patch(u(13), body);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'INVALID_STATE_TRANSITION',
      );
    }
  });

  it('two admins withdrawing at once: the loser rolls back and answers 409', async () => {
    await seedApproved(u(11));
    const original = t.db.$client.exclusive.bind(t.db.$client);
    let releaseFirst!: () => void;
    const firstMayRun = new Promise<void>((resolve) => (releaseFirst = resolve));
    let calls = 0;
    const spy = vi.spyOn(t.db.$client, 'exclusive').mockImplementation((async (
      fn: () => Promise<unknown>,
    ) => {
      calls++;
      if (calls === 1) {
        await firstMayRun;
        return original(fn);
      }
      try {
        return await original(fn);
      } finally {
        releaseFirst();
      }
    }) as never);
    const results = await Promise.all([
      patch(u(11), { action: 'withdraw', rejection_reason: 'First.' }),
      patch(u(11), { action: 'withdraw', rejection_reason: 'Second.' }),
    ]);
    spy.mockRestore();
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      (await t.db.select().from(auditLog)).filter((a) => a.action === 'review.withdrawn'),
    ).toHaveLength(1);
    expect(sendReviewWithdrawnEmail).toHaveBeenCalledTimes(1);
  });

  it('takes the review, its reply and its update off the public list, and keeps them', async () => {
    await seedOwner();
    await seedApproved(u(11));
    const now = '2026-12-03T00:00:00.000Z';
    await t.db.insert(reviewResponses).values({
      id: u(400),
      reviewId: u(11),
      vendorId: VENDOR,
      body: 'Thanks for the review.',
      status: 'published',
      publishedAt: now,
    });
    await t.db.insert(reviewUpdates).values({
      id: u(401),
      reviewId: u(11),
      body: 'Six months on.',
      status: 'approved',
      publishedAt: now,
    });
    const read = async () => {
      const a = new Hono<{ Bindings: Env }>();
      a.onError(errorHandler());
      a.get('/api/products/:slug/reviews', createProductReviewsListHandler(t.factory));
      const res = await a.request(
        '/api/products/revit/reviews',
        {},
        TEST_ENV,
        fakeExecutionContext(),
      );
      return JSON.stringify(await res.json());
    };
    expect(await read()).toContain('Six months on.');
    expect((await withdraw(u(11))).res.status).toBe(200);
    const after = await read();
    expect(after).not.toContain(u(11));
    expect(after).not.toContain('Thanks for the review.');
    expect(after).not.toContain('Six months on.');
    expect(await t.db.select().from(reviewResponses)).toHaveLength(1);
    expect(await t.db.select().from(reviewUpdates)).toHaveLength(1);
  });

  it('the claiming vendor reads a withdrawn notice on GET /api/vendor/notifications', async () => {
    await seedOwner();
    await seedApproved(u(11));
    expect((await withdraw(u(11))).res.status).toBe(200);
    const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    a.onError(errorHandler());
    a.use('*', async (c, next) => {
      c.set('auth', {
        userId: ADMIN,
        email: undefined,
        role: 'vendor_admin',
        vendorId: VENDOR,
        entitlementTier: 'unclaimed',
        entitlement: null,
      });
      await next();
    });
    a.get('/api/vendor/notifications', createListVendorNotificationsHandler(t.factory));
    const res = await a.request('/api/vendor/notifications', {}, TEST_ENV, fakeExecutionContext());
    const { notifications } = (await res.json()) as {
      notifications: Array<{ kind: string; event?: string }>;
    };
    expect(notifications.map((n) => [n.kind, n.event])).toEqual([
      ['review', 'withdrawn'],
      ['review', 'published'],
    ]);
  });

  it('lists withdrawn reviews under ?status=withdrawn with the date and the note', async () => {
    await seedApproved(u(11));
    await withdraw(u(11), 'Ticket 9');
    const res = await listApp().request(
      '/api/admin/reviews?status=withdrawn',
      {},
      TEST_ENV,
      fakeExecutionContext(),
    );
    const body = (await res.json()) as {
      total: number;
      data: Array<{ id: string; withdrawal_note: string; withdrawn_at: string | null }>;
    };
    expect(body.total).toBe(1);
    expect(body.data[0]).toMatchObject({ id: u(11), withdrawal_note: 'Ticket 9' });
    expect(body.data[0]!.withdrawn_at).not.toBeNull();
  });
});
