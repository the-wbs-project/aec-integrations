/**
 * `GET /api/vendor/notifications` (AECI-302 / `STAGE_2_ATTESTATIONS_SPEC.md` §7.2).
 *
 * The endpoint reads the §7.3 `audit_log` ledger, so every fixture here is a
 * `notification.sent` row written the way the sweep writes one. Per the repo
 * split, this spec stubs `c.set('auth', …)` and exercises the handler; the real
 * `requireVendor()` guard cells live in `vendor.authz-matrix.spec.ts`.
 *
 * The load-bearing assertions are the isolation ones: a vendor sees only its own
 * rows, and an ops row (`metadata.vendorId = null`) is invisible to everyone.
 */

import { ListVendorNotificationsResponseSchema } from '@aeci/shared';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { auditLog, vendors } from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { aeciOverrideNotificationAudit } from '../lib/aeci-override-notifications';
import { NOTIFICATION_SENT_ACTION } from '../lib/attestation-notify';
import { claimAddedNotificationAudit } from '../lib/claim-added-notification';
import { productRequestDecisionNotification } from '../lib/product-requests';
import {
  reviewApprovedNotifications,
  reviewResponseDecisionNotification,
} from '../lib/review-notifications';
import {
  threadMessageNotificationAudit,
  type ThreadClosedNotificationMetadata,
} from '../lib/thread-notification';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import {
  NOTIFICATION_HISTORY_DAYS,
  NOTIFICATION_PAGE_SIZE,
  createListVendorNotificationsHandler,
} from './vendor-notifications';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const VENDOR = uuid(1);
const OTHER_VENDOR = uuid(2);
const SEAT = uuid(100);
const CLAIM = uuid(30);

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

let t: TestDb;

const AUTH: AuthzVariables['auth'] = {
  userId: SEAT,
  email: 'ops@autodesk.test',
  role: 'vendor_admin',
  vendorId: VENDOR,
  entitlementTier: 'verified',
  entitlement: { status: 'active', periodEnd: null },
};

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR, slug: 'autodesk', companyName: 'Autodesk' },
    { id: OTHER_VENDOR, slug: 'bentley', companyName: 'Bentley' },
  ]);
});
afterEach(() => t.dispose());

function app(auth: AuthzVariables['auth'] = AUTH) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  a.get('/api/vendor/notifications', createListVendorNotificationsHandler(t.factory));
  return a;
}

async function get(auth?: AuthzVariables['auth']) {
  const res = await app(auth).request(
    '/api/vendor/notifications',
    {},
    TEST_ENV,
    fakeExecutionContext(),
  );
  return { res, body: (await res.json()) as Record<string, unknown> };
}

/** Write a ledger row exactly as `lib/attestation-notify.ts` does. */
async function ledgerRow(
  over: {
    id?: string;
    vendorId?: string | null;
    detector?: string;
    claimId?: string;
    createdAt?: string;
    metadata?: unknown;
  } = {},
) {
  await t.db.insert(auditLog).values({
    id: over.id ?? crypto.randomUUID(),
    actorType: 'system',
    action: NOTIFICATION_SENT_ACTION,
    entityType: 'claim',
    entityId: over.claimId ?? CLAIM,
    metadata:
      over.metadata !== undefined
        ? over.metadata
        : {
            detector: over.detector ?? 'silent-counterparty',
            vendorId: over.vendorId === undefined ? VENDOR : over.vendorId,
            integrationId: uuid(10),
            dataObject: { slug: 'rfis', name: 'RFIs' },
            counterpartProduct: { slug: 'procore', name: 'Procore' },
            pairSlugs: ['revit', 'procore'],
          },
    ...(over.createdAt ? { createdAt: over.createdAt } : {}),
  });
}

describe('GET /api/vendor/notifications', () => {
  it('returns an empty list when the sweep has never nudged this vendor', async () => {
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body).toEqual({ notifications: [] });
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
  });

  it('returns the vendor’s own notifications, newest first', async () => {
    await ledgerRow({ claimId: uuid(31), createdAt: daysAgo(5) });
    await ledgerRow({ claimId: uuid(32), createdAt: daysAgo(1) });

    const { body } = await get();
    const list = body.notifications as Array<Record<string, unknown>>;
    expect(list.map((n) => n.claim_id)).toEqual([uuid(32), uuid(31)]);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
  });

  it('breaks a same-timestamp tie on id, newest id first (AECI-1243)', async () => {
    const at = daysAgo(2);
    await ledgerRow({ id: uuid(901), claimId: uuid(31), createdAt: at });
    await ledgerRow({ id: uuid(903), claimId: uuid(33), createdAt: at });
    await ledgerRow({ id: uuid(902), claimId: uuid(32), createdAt: at });

    const { body } = await get();
    const list = body.notifications as Array<Record<string, unknown>>;
    expect(list.map((n) => n.claim_id)).toEqual([uuid(33), uuid(32), uuid(31)]);
  });

  it('rebuilds the canonical pair path from the stored slugs', async () => {
    await ledgerRow();

    const { body } = await get();
    const [row] = body.notifications as Array<Record<string, unknown>>;
    // `pairSlugs` was stored source-first (revit, procore); the path is
    // alphabetical, so `procore` is the context.
    expect(row.pair_path).toBe('/products/procore/integrations/revit');
    expect(row.detector).toBe('silent-counterparty');
    expect(row.data_object).toEqual({ slug: 'rfis', name: 'RFIs' });
    expect(row.counterpart_product).toEqual({ slug: 'procore', name: 'Procore' });
  });

  it('never shows another vendor’s notifications', async () => {
    await ledgerRow({ vendorId: OTHER_VENDOR });

    const { body } = await get();
    expect(body.notifications).toEqual([]);
  });

  it('never shows an AECi ops row (vendorId null) to any vendor', async () => {
    await ledgerRow({ vendorId: null, detector: 'claim-denied' });
    await ledgerRow({ vendorId: null, detector: 'open-conflict', claimId: uuid(33) });

    expect((await get()).body.notifications).toEqual([]);
    expect((await get({ ...AUTH, vendorId: OTHER_VENDOR })).body.notifications).toEqual([]);
  });

  it('reads the recipient from the vendor_id column on new rows (AECI-1192)', async () => {
    // A row whose metadata carries no `vendorId` at all: only the column can match.
    await t.db.insert(auditLog).values({
      id: crypto.randomUUID(),
      actorType: 'system',
      action: NOTIFICATION_SENT_ACTION,
      entityType: 'claim',
      entityId: CLAIM,
      vendorId: VENDOR,
      metadata: {
        detector: 'silent-counterparty',
        integrationId: uuid(10),
        dataObject: { slug: 'rfis', name: 'RFIs' },
        counterpartProduct: { slug: 'procore', name: 'Procore' },
        pairSlugs: ['revit', 'procore'],
      },
    });
    expect((await get()).body.notifications).toHaveLength(1);
    expect((await get({ ...AUTH, vendorId: OTHER_VENDOR })).body.notifications).toEqual([]);
  });

  it('ignores a vendor-actor row even when its vendor_id column matches', async () => {
    await t.db.insert(auditLog).values({
      id: crypto.randomUUID(),
      actorType: 'user',
      action: 'vendor.updated',
      entityType: 'vendor',
      entityId: VENDOR,
      vendorId: VENDOR,
      metadata: { source: 'vendor-portal', vendorId: VENDOR },
    });
    expect((await get()).body.notifications).toEqual([]);
  });

  it('ignores audit rows that are not notifications', async () => {
    await t.db.insert(auditLog).values({
      id: crypto.randomUUID(),
      actorType: 'user',
      action: 'vendor.updated',
      entityType: 'vendor',
      entityId: VENDOR,
      metadata: { source: 'vendor-portal', vendorId: VENDOR },
    });

    expect((await get()).body.notifications).toEqual([]);
  });

  it('drops rows older than the history window', async () => {
    await ledgerRow({ createdAt: daysAgo(NOTIFICATION_HISTORY_DAYS + 1) });
    await ledgerRow({ claimId: uuid(34), createdAt: daysAgo(2) });

    const list = (await get()).body.notifications as Array<Record<string, unknown>>;
    expect(list.map((n) => n.claim_id)).toEqual([uuid(34)]);
  });

  it('caps the page size', async () => {
    for (let i = 0; i < NOTIFICATION_PAGE_SIZE + 3; i++) {
      await ledgerRow({ claimId: uuid(400 + i) });
    }

    const list = (await get()).body.notifications as unknown[];
    expect(list).toHaveLength(NOTIFICATION_PAGE_SIZE);
  });

  it('skips a row whose snapshot it cannot read, rather than 500ing the tab', async () => {
    // A future detector id, or a shape from a later schema — these rows outlive
    // the code that wrote them, so an unreadable one must degrade quietly.
    await ledgerRow({ metadata: { detector: 'quantum-grain', vendorId: VENDOR } });
    await ledgerRow({ claimId: uuid(35) });

    const list = (await get()).body.notifications as Array<Record<string, unknown>>;
    expect(list.map((n) => n.claim_id)).toEqual([uuid(35)]);
  });
});

describe('GET /api/vendor/notifications — claim_added rows (AECI-1153 / §7.6)', () => {
  const claimAdded = (vendorId: string, extra: Record<string, unknown> = {}) =>
    ledgerRow({
      metadata: claimAddedNotificationAudit(
        'portal-claim-added',
        { actorId: null, actorType: 'user' },
        {
          vendorId,
          addedByVendorId: OTHER_VENDOR,
          addedByName: 'Bentley',
          integrationId: uuid(10),
          integrationName: 'Revit to MicroStation',
          claimId: CLAIM,
          dataObject: { slug: 'rfis', name: 'RFIs' },
          direction: 'inbound',
          counterpartProduct: { slug: 'microstation', name: 'MicroStation' },
          pairSlugs: ['revit', 'microstation'],
          ...extra,
        },
      ).metadata,
    });

  it('maps the ledger row to the claim_added member', async () => {
    await claimAdded(VENDOR);
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    const [row] = body.notifications as Record<string, unknown>[];
    expect(row).toEqual({
      kind: 'claim_added',
      id: expect.any(String),
      claim_id: CLAIM,
      integration_id: uuid(10),
      integration_name: 'Revit to MicroStation',
      data_object: { slug: 'rfis', name: 'RFIs' },
      direction: 'inbound',
      added_by_name: 'Bentley',
      counterpart_product: { slug: 'microstation', name: 'MicroStation' },
      pair_path: '/products/microstation/integrations/revit',
      created_at: expect.any(String),
    });
  });

  it('is isolated to its recipient', async () => {
    await claimAdded(OTHER_VENDOR);
    const { body } = await get();
    expect(body.notifications).toEqual([]);
  });

  it('never carries a note, even if one were in the ledger metadata', async () => {
    await claimAdded(VENDOR, { note: 'private reason' });
    const { body } = await get();
    expect(JSON.stringify(body)).not.toContain('private reason');
  });

  it('skips a claim_added row it cannot read, rather than 500ing the tab', async () => {
    await ledgerRow({ metadata: { kind: 'claim_added', vendorId: VENDOR, direction: 'sideways' } });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body.notifications).toEqual([]);
  });
});

describe('GET /api/vendor/notifications — thread_message rows (AECI-1539 / §15.8)', () => {
  const THREAD = uuid(40);
  const MESSAGE = uuid(41);
  const threadMessage = (vendorId: string, extra: Record<string, unknown> = {}) =>
    ledgerRow({
      metadata: {
        ...(threadMessageNotificationAudit(
          'portal-thread-message',
          { actorId: null, actorType: 'user' },
          {
            vendorId,
            fromVendorId: OTHER_VENDOR,
            fromVendorName: 'Bentley',
            threadId: THREAD,
            messageId: MESSAGE,
            claimId: CLAIM,
            integrationId: uuid(10),
            dataObject: { slug: 'rfis', name: 'RFIs' },
            pairSlugs: ['revit', 'microstation'],
          },
        ).metadata as Record<string, unknown>),
        ...extra,
      },
    });

  it('maps the ledger row to the thread_message member', async () => {
    await threadMessage(VENDOR);
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    const [row] = body.notifications as Record<string, unknown>[];
    expect(row).toEqual({
      kind: 'thread_message',
      id: expect.any(String),
      thread_id: THREAD,
      message_id: MESSAGE,
      claim_id: CLAIM,
      integration_id: uuid(10),
      data_object: { slug: 'rfis', name: 'RFIs' },
      from_vendor_name: 'Bentley',
      pair_path: '/products/microstation/integrations/revit',
      created_at: expect.any(String),
    });
  });

  it('lists only the newest message notice per thread, so a busy thread cannot fill the list', async () => {
    const OTHER_THREAD = uuid(43);
    for (let i = 1; i <= 3; i++) {
      await threadMessage(VENDOR, { messageId: uuid(50 + i) });
      await t.db
        .update(auditLog)
        .set({ createdAt: new Date(Date.now() - (10 - i) * 60_000).toISOString() })
        .where(sql`json_extract(${auditLog.metadata}, '$.messageId') = ${uuid(50 + i)}`);
    }
    await threadMessage(VENDOR, { threadId: OTHER_THREAD, messageId: uuid(60) });
    await ledgerRow();
    const { body } = await get();
    const threadRows = (body.notifications as Record<string, unknown>[]).filter(
      (n) => n.kind === 'thread_message',
    );
    expect(threadRows.map((n) => [n.thread_id, n.message_id])).toEqual([
      [OTHER_THREAD, uuid(60)],
      [THREAD, uuid(53)],
    ]);
    expect(body.notifications).toHaveLength(3);
  });

  it('is isolated to its recipient', async () => {
    await threadMessage(OTHER_VENDOR);
    const { body } = await get();
    expect(body.notifications).toEqual([]);
  });

  it('never carries message text, even if one were in the ledger metadata (§15.7)', async () => {
    await threadMessage(VENDOR, { body: 'private message text' });
    const { body } = await get();
    expect(JSON.stringify(body)).not.toContain('private message text');
  });

  it('skips a thread_message row it cannot read, rather than 500ing the tab', async () => {
    await ledgerRow({ metadata: { kind: 'thread_message', vendorId: VENDOR, threadId: THREAD } });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body.notifications).toEqual([]);
  });
});

describe('GET /api/vendor/notifications — thread_closed rows (AECI-1548 / §15.8)', () => {
  const THREAD = uuid(42);
  const closed = (vendorId: string, extra: Record<string, unknown> = {}) => {
    const metadata: ThreadClosedNotificationMetadata = {
      kind: 'thread_closed',
      notificationId: 'portal-thread-closed',
      vendorId,
      otherVendorId: OTHER_VENDOR,
      otherVendorName: 'Bentley',
      threadId: THREAD,
      claimId: null,
      closedReason: 'claim_removed',
      dataObject: { slug: 'rfis', name: 'RFIs' },
    };
    return ledgerRow({ metadata: { ...metadata, ...extra } });
  };

  it('maps the ledger row to the thread_closed member', async () => {
    await closed(VENDOR);
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    expect(body.notifications).toEqual([
      {
        kind: 'thread_closed',
        id: expect.any(String),
        thread_id: THREAD,
        closed_reason: 'claim_removed',
        cause: null,
        data_object: { slug: 'rfis', name: 'RFIs' },
        other_vendor_name: 'Bentley',
        created_at: expect.any(String),
      },
    ]);
  });

  it('keeps a row whose data object did not resolve, with a null name', async () => {
    await closed(VENDOR, { dataObject: null, otherVendorName: null });
    const { body } = await get();
    const [row] = (body as { notifications: unknown[] }).notifications;
    expect(row).toMatchObject({ data_object: null, other_vendor_name: null });
  });

  it('is isolated to its recipient', async () => {
    await closed(OTHER_VENDOR);
    expect((await get()).body.notifications).toEqual([]);
  });

  it('never carries message text (§15.7)', async () => {
    await closed(VENDOR, { body: 'private message text' });
    expect(JSON.stringify((await get()).body)).not.toContain('private message text');
  });

  it('skips a row with an unknown close reason, rather than 500ing the tab', async () => {
    await closed(VENDOR, { closedReason: 'reopened' });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body.notifications).toEqual([]);
  });
});

describe('GET /api/vendor/notifications — integration_move rows (AECI-2453 / §4.9.7)', () => {
  const PROCORE = { id: uuid(50), name: 'Procore', slug: 'procore' };
  const PPF = { id: uuid(51), name: 'Procore Project Financials', slug: 'procore-pf' };
  const SAGE = { id: uuid(52), name: 'Sage 300', slug: 'sage-300' };
  const moved = (vendorId: string, extra: Record<string, unknown> = {}) =>
    ledgerRow({
      metadata: {
        kind: 'integration_move',
        notificationId: 'portal-integration-move',
        vendorId,
        integrationId: uuid(60),
        anchor: 'evidenced_pair',
        integrationName: 'Sage 300 and Procore',
        ownerVendorId: OTHER_VENDOR,
        ownerName: 'Rivets Sync',
        role: 'unchanged',
        fromProduct: PPF,
        toProduct: PROCORE,
        unchangedProduct: SAGE,
        sameCompany: true,
        inFamily: true,
        kept: { confirmations: 0, contests: 1, reports: 0, links: 0 },
        cleared: { confirmations: 2, contests: 0, reports: 1, links: 0 },
        rekeyed: { confirmations: 0, contests: 0, reports: 0, links: 0 },
        fromPairSlugs: ['procore-pf', 'sage-300'],
        pairSlugs: ['procore', 'sage-300'],
        source: 'vendor-portal',
        ...extra,
      },
    });

  it('maps the ledger row to the integration_move member, and validates the union', async () => {
    await moved(VENDOR);
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    expect(body.notifications).toEqual([
      {
        kind: 'integration_move',
        id: expect.any(String),
        integration_id: uuid(60),
        integration_name: 'Sage 300 and Procore',
        owner_name: 'Rivets Sync',
        role: 'unchanged',
        from_product: PPF,
        to_product: PROCORE,
        unchanged_product: SAGE,
        cleared: { confirmations: 2, contests: 0, reports: 1, links: 0 },
        by_aeci: false,
        pair_path: '/products/procore/integrations/sage-300',
        created_at: expect.any(String),
      },
    ]);
  });

  it('names AEC Integrations on an AECi move', async () => {
    await moved(VENDOR, { source: 'admin' });
    const [row] = (await get()).body.notifications as unknown[];
    expect(row).toMatchObject({ kind: 'integration_move', by_aeci: true });
  });

  it('is isolated to its recipient', async () => {
    await moved(OTHER_VENDOR);
    expect((await get()).body.notifications).toEqual([]);
  });

  it('skips a row it cannot read, rather than 500ing the tab', async () => {
    await moved(VENDOR, { role: 'owner' });
    await moved(VENDOR, { toProduct: null });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body.notifications).toEqual([]);
  });

  it('a contest closed by a move to another product carries the cause', async () => {
    const contest = (cause: string | undefined) =>
      ledgerRow({
        metadata: {
          kind: 'contest',
          vendorId: VENDOR,
          contestId: crypto.randomUUID(),
          integrationId: uuid(60),
          integrationName: 'Sage 300 and Procore',
          field: 'description',
          event: 'closed_by_move',
          pairSlugs: ['procore', 'sage-300'],
          ...(cause ? { cause } : {}),
        },
      });
    await contest('integration_moved');
    await contest(undefined);
    const rows = (await get()).body.notifications as Array<{ cause: unknown }>;
    expect(rows.map((r) => r.cause).sort()).toEqual(['integration_moved', null]);
  });
});

describe('GET /api/vendor/notifications — review rows (AECI-1180 / §11c.12)', () => {
  const PRODUCT = { id: uuid(40), slug: 'revit', name: 'Revit' };
  const ADMIN_ACTOR = { actorId: null, actorType: 'admin' as const };

  it('maps a review row and a review_response row, and validates the union', async () => {
    const [review] = reviewApprovedNotifications(
      'portal-review',
      ADMIN_ACTOR,
      [{ vendorId: VENDOR, vendorSlug: 'autodesk' }],
      { id: uuid(41), title: 'Solid', product: PRODUCT },
    );
    await ledgerRow({ metadata: review!.metadata, createdAt: daysAgo(2) });
    const decision = reviewResponseDecisionNotification('portal-review-response', ADMIN_ACTOR, {
      responseId: uuid(42),
      decision: 'approve',
      vendorId: VENDOR,
      reviewId: uuid(41),
      product: PRODUCT,
      reason: null,
    });
    await ledgerRow({ metadata: decision.metadata, createdAt: daysAgo(1) });

    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    expect(body.notifications).toEqual([
      {
        kind: 'review_response',
        id: expect.any(String),
        event: 'approved',
        response_id: uuid(42),
        review_id: uuid(41),
        product: { slug: 'revit', name: 'Revit' },
        reason: null,
        created_at: expect.any(String),
      },
      {
        kind: 'review',
        id: expect.any(String),
        event: 'published',
        review_id: uuid(41),
        product: { slug: 'revit', name: 'Revit' },
        review_title: 'Solid',
        created_at: expect.any(String),
      },
    ]);
  });

  it('is isolated to its recipient', async () => {
    const [review] = reviewApprovedNotifications(
      'portal-review',
      ADMIN_ACTOR,
      [{ vendorId: OTHER_VENDOR, vendorSlug: 'bentley' }],
      { id: uuid(41), title: 'Solid', product: PRODUCT },
    );
    await ledgerRow({ metadata: review!.metadata });
    expect((await get()).body.notifications).toEqual([]);
  });

  it('skips review rows it cannot read, rather than 500ing the tab', async () => {
    await ledgerRow({ metadata: { kind: 'review', vendorId: VENDOR, reviewId: uuid(41) } });
    await ledgerRow({
      metadata: {
        kind: 'review_response',
        vendorId: VENDOR,
        event: 'withdrawn',
        responseId: uuid(42),
        reviewId: uuid(41),
        product: { slug: 'revit', name: 'Revit' },
      },
    });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body.notifications).toEqual([]);
  });
});

describe('GET /api/vendor/notifications — AECi override rows (AECI-1159 / §11d)', () => {
  const ADMIN_ACTOR = { actorId: null, actorType: 'admin' as const };
  const REASON = 'The logo belonged to a different company.';

  it('maps a listing hide and restore with the record, the kind and the reason (AECI-1238)', async () => {
    const hidden = aeciOverrideNotificationAudit('portal-listing-hidden-by-aeci', ADMIN_ACTOR, {
      event: 'listing_hidden',
      vendorId: VENDOR,
      reason: REASON,
      hideId: uuid(70),
      hideKind: 'lawful_order',
      entityType: 'product',
      entityId: uuid(71),
      recordSubject: { type: 'product', slug: 'revit', name: 'Revit' },
    });
    expect(hidden).toMatchObject({ entityType: 'product', productId: uuid(71), vendorId: VENDOR });
    // The internal note never reaches the notice, even when the caller had one.
    expect(JSON.stringify(hidden.metadata)).not.toContain('internalNote');
    const restored = aeciOverrideNotificationAudit('portal-listing-restored-by-aeci', ADMIN_ACTOR, {
      event: 'listing_restored',
      vendorId: VENDOR,
      reason: 'Resolved.',
      hideId: uuid(70),
      entityType: 'vendor',
      entityId: VENDOR,
      recordSubject: { type: 'vendor', slug: 'autodesk', name: 'Autodesk' },
    });
    await ledgerRow({ metadata: hidden.metadata, createdAt: daysAgo(2) });
    await ledgerRow({ metadata: restored.metadata, createdAt: daysAgo(1) });

    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    expect(body.notifications).toEqual([
      expect.objectContaining({
        kind: 'aeci_override',
        event: 'listing_restored',
        reason: 'Resolved.',
        record_subject: { type: 'vendor', slug: 'autodesk', name: 'Autodesk' },
        hide_kind: null,
        hide_clear_kind: null,
      }),
      expect.objectContaining({
        kind: 'aeci_override',
        event: 'listing_hidden',
        reason: REASON,
        record_subject: { type: 'product', slug: 'revit', name: 'Revit' },
        hide_kind: 'lawful_order',
      }),
    ]);
  });

  it('maps a data flow correction and its lift with the data type and the source (AECI-2139)', async () => {
    const corrected = aeciOverrideNotificationAudit('portal-flow-corrected-by-aeci', ADMIN_ACTOR, {
      event: 'flow_corrected',
      vendorId: VENDOR,
      reason: 'The vendor page lists no RFI sync.',
      correctionId: uuid(80),
      entityType: 'connector_evidenced_pair',
      entityId: uuid(81),
      integrationName: 'Revit and Procore',
      pairSlugs: ['revit', 'procore'],
      dataObjectName: 'RFIs',
      sourceUrl: 'https://example.com/sync',
      redirected: true,
    });
    expect(corrected).toMatchObject({ entityType: 'connector_evidenced_pair', vendorId: VENDOR });
    const lifted = aeciOverrideNotificationAudit(
      'portal-flow-correction-lifted-by-aeci',
      ADMIN_ACTOR,
      {
        event: 'flow_correction_lifted',
        vendorId: VENDOR,
        reason: 'We read the page wrong.',
        correctionId: uuid(80),
        entityType: 'connector_evidenced_pair',
        entityId: uuid(81),
        integrationName: 'Revit and Procore',
        pairSlugs: ['revit', 'procore'],
        dataObjectName: 'RFIs',
        sourceUrl: 'https://example.com/sync',
      },
    );
    await ledgerRow({ metadata: corrected.metadata, createdAt: daysAgo(2) });
    await ledgerRow({ metadata: lifted.metadata, createdAt: daysAgo(1) });

    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    expect(body.notifications).toEqual([
      expect.objectContaining({
        event: 'flow_correction_lifted',
        reason: 'We read the page wrong.',
        integration_id: uuid(81),
        data_object_name: 'RFIs',
        source_url: 'https://example.com/sync',
        flow_redirected: false,
        pair_path: '/products/procore/integrations/revit',
      }),
      expect.objectContaining({
        event: 'flow_corrected',
        reason: 'The vendor page lists no RFI sync.',
        data_object_name: 'RFIs',
        source_url: 'https://example.com/sync',
        flow_redirected: true,
      }),
    ]);
  });

  it('maps the three override events with the reason, and validates the union', async () => {
    const field = aeciOverrideNotificationAudit('portal-field-overridden-by-aeci', ADMIN_ACTOR, {
      event: 'field_overridden',
      vendorId: VENDOR,
      reason: REASON,
      integrationId: uuid(50),
      integrationName: 'Revit for Procore',
      field: 'name',
      pairSlugs: ['revit', 'procore'],
      entityType: 'integration',
    });
    const logo = aeciOverrideNotificationAudit('portal-logo-overridden-by-aeci', ADMIN_ACTOR, {
      event: 'logo_overridden',
      vendorId: VENDOR,
      reason: REASON,
      entityId: uuid(51),
      logoSubject: { type: 'product', slug: 'revit', name: 'Revit' },
      cleared: true,
    });
    const seat = aeciOverrideNotificationAudit('portal-seat-revoked-by-aeci', ADMIN_ACTOR, {
      event: 'seat_revoked',
      vendorId: VENDOR,
      reason: REASON,
      seatUserId: uuid(52),
      seatName: 'Pat Example',
    });
    await ledgerRow({ metadata: field.metadata, createdAt: daysAgo(3) });
    await ledgerRow({ metadata: logo.metadata, createdAt: daysAgo(2) });
    await ledgerRow({ metadata: seat.metadata, createdAt: daysAgo(1) });

    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    const common = {
      kind: 'aeci_override',
      id: expect.any(String),
      reason: REASON,
      integration_id: null,
      integration_name: null,
      field: null,
      pair_path: null,
      logo_subject: null,
      logo_cleared: false,
      seat_name: null,
      record_subject: null,
      value: null,
      license_product: null,
      hide_kind: null,
      hide_clear_kind: null,
      data_object_name: null,
      source_url: null,
      flow_redirected: false,
      move_from_product: null,
      move_to_product: null,
      created_at: expect.any(String),
    };
    expect(body.notifications).toEqual([
      { ...common, event: 'seat_revoked', seat_name: 'Pat Example' },
      {
        ...common,
        event: 'logo_overridden',
        logo_subject: { type: 'product', slug: 'revit', name: 'Revit' },
        logo_cleared: true,
      },
      {
        ...common,
        event: 'field_overridden',
        integration_id: uuid(50),
        integration_name: 'Revit for Procore',
        field: 'name',
        pair_path: '/products/procore/integrations/revit',
      },
    ]);
  });

  it('drops an override row without the vendor-visibility marker, and never reads an internal note', async () => {
    await ledgerRow({
      metadata: {
        kind: 'aeci_override',
        event: 'seat_revoked',
        vendorId: VENDOR,
        reason: 'Written for AECi only.',
      },
    });
    await ledgerRow({
      metadata: {
        kind: 'aeci_override',
        event: 'seat_revoked',
        vendorId: VENDOR,
        reason: REASON,
        reasonVisibility: 'vendor',
        internalNote: 'Never shown.',
      },
    });
    const { body } = await get();
    expect(body.notifications).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain('Written for AECi only.');
    expect(JSON.stringify(body)).not.toContain('Never shown.');
  });

  it('maps a license revoke (AECI-1371), assigned and unassigned, with the reason', async () => {
    const assigned = aeciOverrideNotificationAudit('portal-license-revoked-by-aeci', ADMIN_ACTOR, {
      event: 'license_revoked',
      vendorId: VENDOR,
      reason: REASON,
      billingAccountId: uuid(60),
      licenseId: uuid(61),
      product: { id: uuid(62), slug: 'revit', name: 'Revit' },
    });
    expect(assigned).toMatchObject({
      entityType: 'billing_account',
      entityId: uuid(60),
      productId: uuid(62),
    });
    const unassigned = aeciOverrideNotificationAudit(
      'portal-license-revoked-by-aeci',
      ADMIN_ACTOR,
      {
        event: 'license_revoked',
        vendorId: VENDOR,
        reason: REASON,
        billingAccountId: uuid(60),
        licenseId: uuid(63),
        product: null,
      },
    );
    await ledgerRow({ metadata: assigned.metadata, createdAt: daysAgo(2) });
    await ledgerRow({ metadata: unassigned.metadata, createdAt: daysAgo(1) });

    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    expect(body.notifications).toEqual([
      expect.objectContaining({
        kind: 'aeci_override',
        event: 'license_revoked',
        reason: REASON,
        license_product: null,
      }),
      expect.objectContaining({
        kind: 'aeci_override',
        event: 'license_revoked',
        reason: REASON,
        license_product: { slug: 'revit', name: 'Revit' },
      }),
    ]);
  });

  it('refuses to build a license revoke row under another notification id', () => {
    expect(() =>
      aeciOverrideNotificationAudit('portal-seat-revoked-by-aeci', ADMIN_ACTOR, {
        event: 'license_revoked',
        vendorId: VENDOR,
        reason: REASON,
        billingAccountId: uuid(60),
        licenseId: uuid(61),
        product: null,
      }),
    ).toThrow();
  });

  it('is isolated to its recipient', async () => {
    const seat = aeciOverrideNotificationAudit('portal-seat-revoked-by-aeci', ADMIN_ACTOR, {
      event: 'seat_revoked',
      vendorId: OTHER_VENDOR,
      reason: REASON,
      seatUserId: uuid(52),
      seatName: null,
    });
    await ledgerRow({ metadata: seat.metadata });
    expect((await get()).body.notifications).toEqual([]);
  });
});

describe('product_request rows (AECI-1377)', () => {
  const ACTOR = { actorId: uuid(90), actorType: 'admin' as const };
  const decided = (event: 'added' | 'already_listed' | 'declined', vendorId: string = VENDOR) =>
    productRequestDecisionNotification('portal-product-request-decided', ACTOR, {
      requestId: uuid(60),
      vendorId,
      event,
      requestName: 'FieldNotes',
      product: event === 'declined' ? null : { slug: 'field-notes', name: 'Field Notes' },
      contextProduct: { slug: 'microstation', name: 'MicroStation' },
      reason: event === 'declined' ? 'Not AEC software.' : null,
    });

  it('maps all three decisions, and carries the reason on a decline only', async () => {
    await ledgerRow({ metadata: decided('added').metadata, createdAt: daysAgo(3) });
    await ledgerRow({ metadata: decided('already_listed').metadata, createdAt: daysAgo(2) });
    await ledgerRow({ metadata: decided('declined').metadata, createdAt: daysAgo(1) });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(() => ListVendorNotificationsResponseSchema.parse(body)).not.toThrow();
    const common = {
      kind: 'product_request',
      id: expect.any(String),
      request_id: uuid(60),
      request_name: 'FieldNotes',
      context_product: { slug: 'microstation', name: 'MicroStation' },
      created_at: expect.any(String),
    };
    const listed = { slug: 'field-notes', name: 'Field Notes' };
    expect(body.notifications).toEqual([
      { ...common, event: 'declined', product: null, reason: 'Not AEC software.' },
      { ...common, event: 'already_listed', product: listed, reason: null },
      { ...common, event: 'added', product: listed, reason: null },
    ]);
  });

  it('skips a row it cannot read: an unknown event, or an added row with no product', async () => {
    const meta = decided('added').metadata as Record<string, unknown>;
    await ledgerRow({ metadata: { ...meta, event: 'approved' } });
    await ledgerRow({ metadata: { ...meta, product: null } });
    expect((await get()).body.notifications).toEqual([]);
  });

  it('is isolated to its recipient', async () => {
    await ledgerRow({ metadata: decided('added', OTHER_VENDOR).metadata });
    expect((await get()).body.notifications).toEqual([]);
  });
});
