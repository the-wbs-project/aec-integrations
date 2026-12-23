/**
 * `/api/admin/legal-versions` (AECI-1688) against the in-memory D1 harness. Source of
 * truth: `docs/ADMIN_PANEL_SPEC.md` §5.22, `docs/API_CONTRACTS.md` §6.10 "Legal versions".
 *
 * INVARIANTS. None should be deleted without reopening the decision behind it:
 *
 *   1. **Every refusal writes nothing**, in the issue's order: publishing disabled (409),
 *      not upcoming (422), already published (409), inside the 30-day window (422), PDF
 *      missing, not a PDF or over 5 MB (409).
 *   2. **A publish writes the row and its audit row in ONE batch.** A lost race on the
 *      unique index is a 409, never a 500.
 *   3. **Only a material publish enqueues the notice** (AECI-1620): one message per
 *      company, after the commit, with the outcome and its audit row in one batch. A
 *      non-material publish enqueues nothing, and since AECI-1977 (ruling 62) only a Terms
 *      or Privacy version may be non-material. A failed fan-out leaves
 *      `notice_enqueued_at` NULL so the page can show it.
 *   5. **The re-send** refuses in order (gate, unknown id, not material, already in
 *      effect), records its outcome with a `legal_version.notice_resent` audit row in one
 *      batch, and answers 503 after recording an incomplete fan-out.
 *   4. **The effective moment is 12:00 UTC** of the upcoming day, for the row and the
 *      window alike.
 */

import {
  AdminLegalVersionsResponseSchema,
  ApiErrorCode,
  LEGAL_AGREEMENT_CURRENT_VERSIONS,
  LEGAL_IN_FORCE_MAPS,
  LEGAL_PDF_MAX_BYTES,
  PublishLegalVersionResponseSchema,
  ResendLegalNoticeResponseSchema,
  type LegalAgreementDocument,
  type LegalAgreementUpcomingVersion,
  type LegalInForceMaps,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  legalNoticeDeliveries,
  legalNoticeReaderDeliveries,
  legalVersions,
  notificationSends,
  profiles,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import type { DbFactory } from '../lib/handler-utils';
import { sha256OfBytes } from '../lib/legal-versions';
import { logBatchToPosthog } from '../posthog';
import { makeTestDb, type TestDb } from '../test/d1';
import { makeFakeR2Bucket, type FakeR2Bucket } from '../test/fake-r2';
import { fakeExecutionContext } from '../test/helpers';
import { seedLicense } from '../test/licenses';
import {
  createAdminLegalVersionsHandler,
  createPublishLegalVersionHandler,
  createResendLegalNoticeHandler,
  isDuplicateVersionError,
  LEGAL_VERSION_NOTICE_QUEUED_ACTION,
  LEGAL_VERSION_NOTICE_RESENT_ACTION,
  LEGAL_VERSION_PUBLISHED_ACTION,
} from './admin-legal-versions';

// AECI-2479: written for the pre-launch maps (`test/pre-launch-legal-maps.ts`).
vi.mock('@aeci/shared/api/agreements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aeci/shared/api/agreements')>()),
  ...(await import('../test/pre-launch-legal-maps')).PRE_LAUNCH_LEGAL_MAPS,
}));

vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

const NOW = new Date('2026-11-12T12:00:00.000Z');
const ADMIN = '00000000-0000-4000-8000-000000000900';
const PDF = new TextEncoder().encode('%PDF-1.7\nvendor terms 1.4\n%%EOF\n');
const VT_KEY = 'legal/vendor-terms/v1.4.pdf';

/** 45 days out: outside the window. */
const FAR_DAY = '2026-12-27';
/** 10 days out: inside it. */
const NEAR_DAY = '2026-11-22';

type Upcoming = Partial<Record<LegalAgreementDocument, LegalAgreementUpcomingVersion>>;
const VT_UPCOMING: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: FAR_DAY } };

/**
 * AECI-2478: the committed maps with each agreement's and reader document's build version
 * DATED, so its next version is a LATER version and keeps the 30-day window. With the real
 * maps every document is still a draft, so every publish here would be a first version.
 * The policies have no effective-day map: a later policy version needs an earlier row.
 */
const LATER: LegalInForceMaps = {
  ...LEGAL_IN_FORCE_MAPS,
  agreementEffectiveOn: {
    vendor_terms: { '1.3': '2026-06-01' },
    managed_plan: { '1.1': '2026-06-01' },
  },
  readerEffectiveOn: { terms: { '1.1': '2026-06-01' }, privacy: { '1.1': '2026-06-01' } },
};

let t: TestDb;
let bucket: FakeR2Bucket;
beforeEach(async () => {
  vi.mocked(logBatchToPosthog).mockClear();
  t = await makeTestDb();
  bucket = makeFakeR2Bucket();
  await t.db.insert(profiles).values({ id: ADMIN, role: 'admin' });
});
afterEach(() => t.dispose());

function app(
  upcoming: Upcoming,
  factory: DbFactory = t.factory,
  now: Date | (() => Date) = NOW,
  maps: LegalInForceMaps = LEGAL_IN_FORCE_MAPS,
) {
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
  const deps = { now: typeof now === 'function' ? now : () => now, upcoming, maps };
  a.get('/api/admin/legal-versions', createAdminLegalVersionsHandler(factory, deps));
  a.post('/api/admin/legal-versions', createPublishLegalVersionHandler(factory, deps));
  a.post('/api/admin/legal-versions/:id/notice', createResendLegalNoticeHandler(factory, deps));
  return a;
}

/** The env a publish sees. `queues` stand in for every queue binding, to prove none is used. */
function envWith(over: Partial<Record<string, unknown>> = {}) {
  const queue = { send: vi.fn(), sendBatch: vi.fn() };
  const legalQueue = { send: vi.fn(), sendBatch: vi.fn(async (_messages: unknown[]) => undefined) };
  const env = {
    ENV: 'staging',
    LEGAL_PUBLISH_ENABLED: 'true',
    UPLOADS: bucket as unknown as R2Bucket,
    CACHE_PURGE_QUEUE: queue,
    OWNERSHIP_SYNC_QUEUE: queue,
    LEGAL_NOTICE_QUEUE: legalQueue,
    RESEND_API_KEY: 're_test',
    ...over,
  } as unknown as Env;
  return { env, queue, legalQueue: (over.LEGAL_NOTICE_QUEUE as typeof legalQueue) ?? legalQueue };
}

const body = (over: Record<string, unknown> = {}) => ({
  document: 'vendor_terms',
  version: '1.4',
  material: true,
  requires_acceptance: false,
  summary: ['Claims end after 90 days without a seat.'],
  ...over,
});

const putPdf = (bytes: Uint8Array = PDF, key = VT_KEY) => bucket.put(key, bytes.slice().buffer);

async function post(
  payload: unknown,
  opts: {
    upcoming?: Upcoming;
    env?: Partial<Record<string, unknown>>;
    factory?: DbFactory;
    now?: Date;
    /** AECI-2478: `LATER` makes the version a later one, so the 30-day window applies. */
    maps?: LegalInForceMaps;
  } = {},
) {
  const ctx = fakeExecutionContext();
  const { env, queue, legalQueue } = envWith(opts.env);
  const res = await app(opts.upcoming ?? VT_UPCOMING, opts.factory, opts.now, opts.maps).request(
    '/api/admin/legal-versions',
    {
      method: 'POST',
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    },
    env,
    ctx,
  );
  await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map((call) => call[0]));
  return Object.assign(res, { queue, legalQueue, ctx });
}

/** The `legal_version.published` audit rows: a fan-out adds its own. */
const publishedAudits = async () =>
  (await t.db.select().from(auditLog)).filter((a) => a.action === LEGAL_VERSION_PUBLISHED_ACTION);

const codeOf = async (res: Response) =>
  ((await res.clone().json()) as { error: { code: string } }).error.code;

async function expectRefused(res: Response, status: number, code: string): Promise<void> {
  expect(res.status).toBe(status);
  expect(await codeOf(res)).toBe(code);
  expect(await t.db.select().from(legalVersions)).toEqual([]);
  expect(await t.db.select().from(auditLog)).toEqual([]);
}

/** A factory whose existence read always misses: the other publish has not committed yet. */
function lostRaceFactory(): DbFactory {
  return (env) => {
    const ctx = t.factory(env);
    const query = new Proxy(ctx.db.query, {
      get(target, prop, receiver) {
        if (prop === 'legalVersions') return { findFirst: async () => undefined };
        return Reflect.get(target, prop, receiver);
      },
    });
    const db = new Proxy(ctx.db, {
      get(target, prop) {
        if (prop === 'query') return query;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { ...ctx, db };
  };
}

describe('POST /api/admin/legal-versions: refusals, in order', () => {
  it('refuses when the tier has publishing off (409 LEGAL_PUBLISH_DISABLED), before the body', async () => {
    await putPdf();
    for (const value of ['false', undefined, 'TRUE', '1']) {
      await expectRefused(
        await post(body(), { env: { LEGAL_PUBLISH_ENABLED: value } }),
        409,
        ApiErrorCode.LEGAL_PUBLISH_DISABLED,
      );
    }
    // Before the body: an invalid body still gets the gate's answer.
    await expectRefused(
      await post('not json', { env: { LEGAL_PUBLISH_ENABLED: 'false' } }),
      409,
      ApiErrorCode.LEGAL_PUBLISH_DISABLED,
    );
  });

  it('refuses a version that is not the upcoming entry (422 LEGAL_VERSION_NOT_UPCOMING)', async () => {
    await putPdf();
    await expectRefused(
      await post(body({ version: '1.5' })),
      422,
      ApiErrorCode.LEGAL_VERSION_NOT_UPCOMING,
    );
    await expectRefused(
      await post(body({ document: 'managed_plan', requires_acceptance: true })),
      422,
      ApiErrorCode.LEGAL_VERSION_NOT_UPCOMING,
    );
    await expectRefused(
      await post(body(), { upcoming: {} }),
      422,
      ApiErrorCode.LEGAL_VERSION_NOT_UPCOMING,
    );
  });

  it('refuses a version already published (409 LEGAL_VERSION_EXISTS)', async () => {
    await putPdf();
    expect((await post(body())).status).toBe(201);
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe(ApiErrorCode.LEGAL_VERSION_EXISTS);
    expect(await t.db.select().from(legalVersions)).toHaveLength(1);
    expect(await publishedAudits()).toHaveLength(1);
  });

  it('answers a lost race on the unique index with 409 LEGAL_VERSION_EXISTS, not 500', async () => {
    await putPdf();
    expect((await post(body())).status).toBe(201);
    // The second publish's existence read misses, so it reaches the batch and the index.
    const res = await post(body(), { factory: lostRaceFactory() });
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe(ApiErrorCode.LEGAL_VERSION_EXISTS);
    expect(await t.db.select().from(legalVersions)).toHaveLength(1);
    // The batch rolled back whole: the loser's audit row is not there either.
    expect(await publishedAudits()).toHaveLength(1);
  });

  it('checks the published row before the window (409 beats 422)', async () => {
    await putPdf();
    await post(body());
    const near: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: NEAR_DAY } };
    expect(await codeOf(await post(body(), { upcoming: near }))).toBe(
      ApiErrorCode.LEGAL_VERSION_EXISTS,
    );
  });

  it('refuses a version inside the 30-day window (422 LEGAL_NOTICE_WINDOW, reason too_soon)', async () => {
    await putPdf();
    const near: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: NEAR_DAY } };
    const res = await post(body(), { upcoming: near, maps: LATER });
    await expectRefused(res, 422, ApiErrorCode.LEGAL_NOTICE_WINDOW);
    const out = (await res.json()) as { error: { message: string; details: { reason: string } } };
    expect(out.error.details.reason).toBe('too_soon');
    expect(out.error.message).toMatch(
      /less than 30 days away\. Move the effective date, or for the Vendor Terms or a policy they incorporate give an expedited reason\./,
    );
  });

  it('tells a passed date apart (reason passed), with or without an expedited reason', async () => {
    await putPdf();
    const past: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: '2026-11-01' } };
    for (const extra of [{}, { expedited_reason: 'law' }]) {
      const res = await post(body(extra), { upcoming: past });
      await expectRefused(res, 422, ApiErrorCode.LEGAL_NOTICE_WINDOW);
      const out = (await res.json()) as {
        error: { message: string; details: { reason: string } };
      };
      expect(out.error.details.reason).toBe('passed');
      expect(out.error.message).toMatch(
        /already passed\. Move the effective date; an expedited reason does not help\./,
      );
    }
  });

  it('measures the window to 12:00 UTC of the effective day', async () => {
    await putPdf();
    // 2026-12-12 12:00 UTC is exactly 30 days after NOW: allowed.
    const edge: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: '2026-12-12' } };
    // One millisecond later it is 30 days less 1 ms away: refused.
    await expectRefused(
      await post(body(), { upcoming: edge, now: new Date(NOW.getTime() + 1), maps: LATER }),
      422,
      ApiErrorCode.LEGAL_NOTICE_WINDOW,
    );
    const res = await post(body(), { upcoming: edge, maps: LATER });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(new Date(row!.effectiveAt).toISOString()).toBe('2026-12-12T12:00:00.000Z');
  });

  it('checks the window before the PDF (422 beats 409)', async () => {
    const near: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: NEAR_DAY } };
    await expectRefused(
      await post(body(), { upcoming: near, maps: LATER }),
      422,
      ApiErrorCode.LEGAL_NOTICE_WINDOW,
    );
  });

  it('lets an expedited Vendor Terms change in sooner, but only while it is in the future', async () => {
    await putPdf();
    const past: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: '2026-11-01' } };
    await expectRefused(
      await post(body({ expedited_reason: 'law' }), { upcoming: past, maps: LATER }),
      422,
      ApiErrorCode.LEGAL_NOTICE_WINDOW,
    );
    // Today at 12:00 UTC is NOW itself: not in the future.
    const today: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: '2026-11-12' } };
    await expectRefused(
      await post(body({ expedited_reason: 'error' }), { upcoming: today, maps: LATER }),
      422,
      ApiErrorCode.LEGAL_NOTICE_WINDOW,
    );
    const near: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: NEAR_DAY } };
    const res = await post(body({ expedited_reason: 'law' }), { upcoming: near, maps: LATER });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row?.expeditedReason).toBe('law');
    expect(row?.shortWindowReason).toBeNull();
  });

  it('records no expedited reason on a version that gave the full 30 days', async () => {
    await putPdf();
    expect((await post(body({ expedited_reason: 'law' }))).status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row?.expeditedReason).toBeNull();
  });

  it('never expedites a Managed plan version (400 on the reason)', async () => {
    await putPdf(PDF, 'legal/managed-plan-agreement/v1.2.pdf');
    const mp: Upcoming = { managed_plan: { version: '1.2', effectiveOn: NEAR_DAY } };
    const res = await post(
      body({
        document: 'managed_plan',
        version: '1.2',
        requires_acceptance: true,
        expedited_reason: 'error',
      }),
      { upcoming: mp },
    );
    expect(res.status).toBe(400);
    expect(await t.db.select().from(legalVersions)).toEqual([]);
  });

  it('refuses a missing, non-PDF or unbound file (409 LEGAL_PDF_MISSING)', async () => {
    await expectRefused(await post(body()), 409, ApiErrorCode.LEGAL_PDF_MISSING);
    await putPdf(new TextEncoder().encode('<html>not a pdf</html>'));
    await expectRefused(await post(body()), 409, ApiErrorCode.LEGAL_PDF_MISSING);
    await putPdf();
    await expectRefused(
      await post(body(), { env: { UPLOADS: undefined } }),
      409,
      ApiErrorCode.LEGAL_PDF_MISSING,
    );
  });

  it('refuses a PDF over 5 MB (409 LEGAL_PDF_MISSING), and accepts one of exactly 5 MB', async () => {
    const big = new Uint8Array(LEGAL_PDF_MAX_BYTES + 1);
    big.set(PDF);
    await putPdf(big);
    const res = await post(body());
    await expectRefused(res, 409, ApiErrorCode.LEGAL_PDF_MISSING);
    const out = (await res.json()) as { error: { details: { problem: string } } };
    expect(out.error.details.problem).toBe('too_large');

    const max = new Uint8Array(LEGAL_PDF_MAX_BYTES);
    max.set(PDF);
    await putPdf(max);
    const ok = await post(body());
    expect(ok.status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row?.pdfBytes).toBe(LEGAL_PDF_MAX_BYTES);
    expect(row?.pdfSha256).toBe(await sha256OfBytes(max));
  });

  it('refuses requires_acceptance without material (400), and a non-JSON body (400)', async () => {
    await putPdf();
    const res = await post(body({ material: false, requires_acceptance: true }));
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe(ApiErrorCode.VALIDATION_FAILED);
    const bad = await post('{nope');
    expect(bad.status).toBe(400);
    expect(await codeOf(bad)).toBe(ApiErrorCode.MALFORMED_REQUEST);
    expect(await t.db.select().from(legalVersions)).toEqual([]);
  });

  it('validates the summary: 1 to 10 one-line bullets of up to 300 characters', async () => {
    await putPdf();
    for (const summary of [
      [],
      Array.from({ length: 11 }, (_, i) => `Bullet ${i}`),
      ['x'.repeat(301)],
      ['two\nlines'],
      ['   '],
      ['tab\there'],
      ['bidi \u202E override'],
      ['zero\u200Bwidth'],
      ['line\u2028separator'],
    ]) {
      const res = await post(body({ summary }));
      expect(res.status, JSON.stringify(summary).slice(0, 40)).toBe(400);
    }
    expect(await t.db.select().from(legalVersions)).toEqual([]);
  });
});

describe('POST /api/admin/legal-versions: the publish', () => {
  it('writes the row and its audit row, then records an empty fan-out', async () => {
    await putPdf();
    const res = await post(
      body({
        requires_acceptance: true,
        summary: ['  Claims end after 90 days without a seat.  ', 'The notice address moves.'],
      }),
    );

    expect(res.status).toBe(201);
    const out = PublishLegalVersionResponseSchema.parse(await res.json());
    expect(out.legal_version).toMatchObject({
      document: 'vendor_terms',
      version: '1.4',
      effective_at: '2026-12-27T12:00:00.000Z',
      material: true,
      requires_acceptance: true,
      summary: ['Claims end after 90 days without a seat.', 'The notice address moves.'],
      expedited_reason: null,
      pdf_key: VT_KEY,
      pdf_sha256: await sha256OfBytes(PDF),
      pdf_bytes: PDF.length,
      published_by: ADMIN,
      published_at: NOW.toISOString(),
      notice_enqueued_at: null,
      notice_vendor_count: null,
    });

    const [row] = await t.db.select().from(legalVersions);
    const audits = await publishedAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: LEGAL_VERSION_PUBLISHED_ACTION,
      entityType: 'legal_version',
      entityId: row!.id,
      actorId: ADMIN,
      actorType: 'admin',
    });
    expect(audits[0]?.afterState).toMatchObject({
      version: '1.4',
      material: true,
      requires_acceptance: true,
      pdf_sha256: row!.pdfSha256,
    });

    // No company to notify: nothing queued, and the fan-out is recorded as complete.
    expect(res.queue.send).not.toHaveBeenCalled();
    expect(res.queue.sendBatch).not.toHaveBeenCalled();
    expect(res.legalQueue.sendBatch).not.toHaveBeenCalled();
    expect(row).toMatchObject({ noticeEnqueuedAt: NOW.toISOString(), noticeVendorCount: 0 });
    expect(vi.mocked(logBatchToPosthog).mock.calls[0]?.[3]).toEqual([
      expect.objectContaining({ action: LEGAL_VERSION_PUBLISHED_ACTION, entity_id: row!.id }),
    ]);
  });

  it('builds the R2 key from the upcoming entry, not the request', async () => {
    await putPdf();
    // A padded version still trims to the upcoming one; the key never carries input.
    const res = await post(body({ version: ' 1.4 ' }));
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ version: '1.4', pdfKey: VT_KEY });
  });

  it('rolls the batch back whole when the audit insert fails', async () => {
    await putPdf();
    await t.run('DROP TABLE audit_log');
    const res = await post(body());
    expect(res.status).toBe(500);
    expect(await t.db.select().from(legalVersions)).toEqual([]);
  });
});

describe('GET /api/admin/legal-versions', () => {
  const get = async (upcoming: Upcoming, env: Partial<Record<string, unknown>> = {}) => {
    const res = await app(upcoming).request(
      '/api/admin/legal-versions',
      {},
      envWith(env).env,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    return AdminLegalVersionsResponseSchema.parse(await res.json());
  };

  it('lists each upcoming entry with its published row or null', async () => {
    await putPdf();
    const upcoming: Upcoming = {
      ...VT_UPCOMING,
      managed_plan: { version: '1.2', effectiveOn: FAR_DAY },
    };
    await post(body(), { upcoming });
    const [row] = await t.db.select().from(legalVersions);

    const out = await get(upcoming);
    expect(out.publish_enabled).toBe(true);
    expect(out.upcoming).toHaveLength(2);
    expect(out.upcoming[0]).toMatchObject({
      document: 'vendor_terms',
      version: '1.4',
      effective_on: FAR_DAY,
      effective_at: '2026-12-27T12:00:00.000Z',
      current_version: LEGAL_AGREEMENT_CURRENT_VERSIONS.vendor_terms,
      published: { id: row!.id, requires_acceptance: false },
    });
    expect(out.upcoming[1]).toMatchObject({ document: 'managed_plan', published: null });
  });

  it('ignores a published row of a version that is no longer upcoming', async () => {
    await putPdf();
    await post(body());
    const out = await get({ vendor_terms: { version: '1.5', effectiveOn: FAR_DAY } });
    expect(out.upcoming[0]).toMatchObject({ version: '1.5', published: null });
  });

  it('reports the tier switch', async () => {
    expect((await get({}, { LEGAL_PUBLISH_ENABLED: 'false' })).publish_enabled).toBe(false);
  });

  it('is empty when nothing is upcoming', async () => {
    expect(await get({})).toEqual({ publish_enabled: true, upcoming: [] });
  });
});

describe('isDuplicateVersionError', () => {
  it('finds the index name through a cause chain, and nothing else', () => {
    // The Postgres shape: SQLSTATE 23505 with the table and constraint the error names.
    const unique = (table: string, constraint: string) =>
      Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        table,
        constraint,
      });
    const inner = unique('legal_versions', 'legal_versions_document_version_key');
    expect(isDuplicateVersionError(new Error('batch failed', { cause: inner }))).toBe(true);
    expect(isDuplicateVersionError(unique('audit_log', 'audit_log_pkey'))).toBe(false);
  });
});

// ─── AECI-1620: the change notice ─────────────────────────────────────────────

const V1 = '11111111-1111-4111-8111-000000000001';
const V2 = '11111111-1111-4111-8111-000000000002';
const V3 = '11111111-1111-4111-8111-000000000003';

/** Three companies: two with an unbanned seat, one whose only seat is banned. */
async function seedCompanies(): Promise<void> {
  await t.db.insert(vendors).values([
    { id: V1, slug: 'one', companyName: 'One', verified: true, maintainedBy: 'vendor' },
    { id: V2, slug: 'two', companyName: 'Two', verified: true, maintainedBy: 'vendor' },
    { id: V3, slug: 'three', companyName: 'Three', verified: true, maintainedBy: 'vendor' },
  ]);
  await t.db.insert(profiles).values([
    { id: crypto.randomUUID(), role: 'vendor_admin', vendorId: V1, seatOwner: true },
    { id: crypto.randomUUID(), role: 'vendor_admin', vendorId: V2 },
    {
      id: crypto.randomUUID(),
      role: 'vendor_admin',
      vendorId: V3,
      bannedAt: '2026-11-01T00:00:00.000Z',
    },
  ]);
}

const queuedVendorIds = (q: { sendBatch: ReturnType<typeof vi.fn> }) =>
  q.sendBatch.mock.calls.flatMap(([msgs]) =>
    (msgs as { body: { vendorId: string } }[]).map((m) => m.body.vendorId),
  );

describe('POST /api/admin/legal-versions: the notice fan-out', () => {
  it('queues one message per Vendor Terms company with an unbanned seat, and records it', async () => {
    await putPdf();
    await seedCompanies();
    const res = await post(body());
    expect(res.status).toBe(201);

    expect(queuedVendorIds(res.legalQueue)).toEqual([V1, V2]);
    const [row] = await t.db.select().from(legalVersions);
    expect(res.legalQueue.sendBatch.mock.calls[0]?.[0]).toEqual([
      { body: { legalVersionId: row!.id, vendorId: V1, enqueuedAt: NOW.toISOString() } },
      { body: { legalVersionId: row!.id, vendorId: V2, enqueuedAt: NOW.toISOString() } },
    ]);
    expect(row).toMatchObject({ noticeEnqueuedAt: NOW.toISOString(), noticeVendorCount: 2 });
    const queuedAudit = (await t.db.select().from(auditLog)).find(
      (a) => a.action === LEGAL_VERSION_NOTICE_QUEUED_ACTION,
    );
    expect(queuedAudit).toMatchObject({ entityId: row!.id, actorId: ADMIN });
    expect(queuedAudit?.afterState).toMatchObject({ complete: true, notice_vendor_count: 2 });
  });

  it('queues Managed plan companies with a live subscription of any source', async () => {
    const MP_KEY = 'legal/managed-plan-agreement/v1.2.pdf';
    await putPdf(PDF, MP_KEY);
    await seedCompanies();
    await seedLicense(t.db, V1, { source: 'stripe' });
    await seedLicense(t.db, V3, { source: 'complimentary', endsAt: '2027-06-01T00:00:00.000Z' });
    await seedLicense(t.db, V2, { source: 'invoice', endedAt: '2026-10-01T00:00:00.000Z' });
    const res = await post(
      body({ document: 'managed_plan', version: '1.2', requires_acceptance: true }),
      { upcoming: { managed_plan: { version: '1.2', effectiveOn: FAR_DAY } } },
    );
    expect(res.status).toBe(201);
    // V2's only subscription ended; V3 is a grant-style complimentary account, still told.
    expect(queuedVendorIds(res.legalQueue)).toEqual([V1, V3]);
  });

  it('chunks at 100 messages per sendBatch', async () => {
    await putPdf();
    const ids = Array.from(
      { length: 205 },
      (_, i) => `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
    );
    await t.db
      .insert(vendors)
      .values(
        ids.map((id, i) => ({ id, slug: `v${i}`, companyName: `V${i}`, maintainedBy: 'vendor' })),
      );
    await t.db
      .insert(profiles)
      .values(ids.map((vendorId) => ({ id: crypto.randomUUID(), role: 'vendor_admin', vendorId })));
    const res = await post(body());
    expect(res.legalQueue.sendBatch.mock.calls.map(([m]) => (m as unknown[]).length)).toEqual([
      100, 100, 5,
    ]);
    const [row] = await t.db.select().from(legalVersions);
    expect(row?.noticeVendorCount).toBe(205);
  });

  // AECI-1977 (ruling 62): both agreements promise the email for every version, so neither
  // may be published as not material. Only a Terms or Privacy version can skip the email.
  it('refuses a non-material Vendor Terms or Managed plan version (400), writing and queuing nothing', async () => {
    await putPdf();
    await putPdf(PDF, 'legal/managed-plan-agreement/v1.2.pdf');
    await seedCompanies();
    const vt = await post(body({ material: false, requires_acceptance: false }));
    await expectRefused(vt, 400, ApiErrorCode.VALIDATION_FAILED);
    expect(vt.legalQueue.sendBatch).not.toHaveBeenCalled();
    const mp = await post(
      body({
        document: 'managed_plan',
        version: '1.2',
        material: false,
        requires_acceptance: false,
      }),
      { upcoming: { managed_plan: { version: '1.2', effectiveOn: FAR_DAY } } },
    );
    await expectRefused(mp, 400, ApiErrorCode.VALIDATION_FAILED);
    expect(mp.legalQueue.sendBatch).not.toHaveBeenCalled();
  });

  // AECI-2431 (ruling 91): the Managed Plan Agreement asks monthly customers to accept every
  // new version, so a version without the acceptance flag is refused.
  it('refuses a Managed plan version that does not need acceptance (400), writing and queuing nothing', async () => {
    await putPdf(PDF, 'legal/managed-plan-agreement/v1.2.pdf');
    await seedCompanies();
    const mp = await post(
      body({ document: 'managed_plan', version: '1.2', requires_acceptance: false }),
      { upcoming: { managed_plan: { version: '1.2', effectiveOn: FAR_DAY } } },
    );
    await expectRefused(mp, 400, ApiErrorCode.VALIDATION_FAILED);
    expect(mp.legalQueue.sendBatch).not.toHaveBeenCalled();
    expect(await t.db.select().from(legalVersions)).toEqual([]);
  });

  it('leaves notice_enqueued_at NULL with the partial count when a chunk fails', async () => {
    await putPdf();
    await seedCompanies();
    const failing = {
      send: vi.fn(),
      sendBatch: vi.fn(async () => {
        throw new Error('queue down');
      }),
    };
    const res = await post(body(), { env: { LEGAL_NOTICE_QUEUE: failing } });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ noticeEnqueuedAt: null, noticeVendorCount: 0 });
    const queuedAudit = (await t.db.select().from(auditLog)).find(
      (a) => a.action === LEGAL_VERSION_NOTICE_QUEUED_ACTION,
    );
    expect(queuedAudit?.afterState).toMatchObject({ complete: false, failure: 'send_batch' });
  });

  it('records an unbound queue as not finished', async () => {
    await putPdf();
    await seedCompanies();
    await post(body(), { env: { LEGAL_NOTICE_QUEUE: undefined } });
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ noticeEnqueuedAt: null, noticeVendorCount: 0 });
  });
});

describe('POST /api/admin/legal-versions/:id/notice', () => {
  async function resend(
    id: string,
    opts: { env?: Partial<Record<string, unknown>>; now?: Date | (() => Date) } = {},
  ) {
    const ctx = fakeExecutionContext();
    const { env, legalQueue } = envWith(opts.env);
    const res = await app(VT_UPCOMING, t.factory, opts.now).request(
      `/api/admin/legal-versions/${id}/notice`,
      { method: 'POST' },
      env,
      ctx,
    );
    await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map((call) => call[0]));
    return Object.assign(res, { legalQueue });
  }
  const published = async (over: Record<string, unknown> = {}) => {
    await putPdf();
    await post(body(over), { env: { LEGAL_NOTICE_QUEUE: undefined } });
    const [row] = await t.db.select().from(legalVersions);
    return row!;
  };
  const resentAudits = async () =>
    (await t.db.select().from(auditLog)).filter(
      (a) => a.action === LEGAL_VERSION_NOTICE_RESENT_ACTION,
    );

  it('refuses when publishing is off (409), before reading the row', async () => {
    const res = await resend('nope', { env: { LEGAL_PUBLISH_ENABLED: 'false' } });
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe(ApiErrorCode.LEGAL_PUBLISH_DISABLED);
  });

  it('answers 404 for an unknown id', async () => {
    const res = await resend('00000000-0000-4000-8000-00000000dead');
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe(ApiErrorCode.NOT_FOUND);
  });

  it('refuses a non-material version (409 LEGAL_NOTICE_NOT_MATERIAL) and writes nothing', async () => {
    // A row recorded before AECI-1977, when a Vendor Terms version could be non-material.
    const row = await published();
    await t.db.update(legalVersions).set({ material: false }).where(eq(legalVersions.id, row.id));
    const res = await resend(row.id);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe(ApiErrorCode.LEGAL_NOTICE_NOT_MATERIAL);
    expect(res.legalQueue.sendBatch).not.toHaveBeenCalled();
    expect(await resentAudits()).toEqual([]);
  });

  it('refuses once the version is in effect (422 LEGAL_NOTICE_TOO_LATE)', async () => {
    const row = await published();
    const res = await resend(row.id, { now: new Date('2026-12-27T12:00:00.000Z') });
    expect(res.status).toBe(422);
    expect(await codeOf(res)).toBe(ApiErrorCode.LEGAL_NOTICE_TOO_LATE);
    expect(res.legalQueue.sendBatch).not.toHaveBeenCalled();
  });

  it('re-reads the audience, re-enqueues and audits in one batch with the outcome', async () => {
    // Published before any company existed: an empty, complete fan-out.
    const row = await published();
    expect(row).toMatchObject({ noticeEnqueuedAt: NOW.toISOString(), noticeVendorCount: 0 });
    await seedCompanies();

    const res = await resend(row.id);
    expect(res.status).toBe(200);
    const out = ResendLegalNoticeResponseSchema.parse(await res.json());
    expect(out.legal_version).toMatchObject({
      notice_enqueued_at: NOW.toISOString(),
      notice_vendor_count: 2,
    });
    expect(queuedVendorIds(res.legalQueue)).toEqual([V1, V2]);
    const [after] = await t.db.select().from(legalVersions);
    expect(after).toMatchObject({ noticeEnqueuedAt: NOW.toISOString(), noticeVendorCount: 2 });
    const audits = await resentAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      entityId: row.id,
      actorId: ADMIN,
      entityType: 'legal_version',
    });
    expect(audits[0]?.beforeState).toEqual({
      notice_enqueued_at: NOW.toISOString(),
      notice_vendor_count: 0,
    });
    expect(audits[0]?.afterState).toMatchObject({ complete: true, notice_vendor_count: 2 });
  });

  it('records an incomplete fan-out, then answers 503 LEGAL_NOTICE_ENQUEUE_FAILED', async () => {
    const row = await published();
    await seedCompanies();
    const res = await resend(row.id, { env: { LEGAL_NOTICE_QUEUE: undefined } });
    expect(res.status).toBe(503);
    expect(await codeOf(res)).toBe(ApiErrorCode.LEGAL_NOTICE_ENQUEUE_FAILED);
    const audits = await resentAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.afterState).toMatchObject({ complete: false, failure: 'unbound' });
  });

  it('does not stamp "queued" over the expired mark when the moment passes mid-fan-out', async () => {
    // Race order: the re-send passes its check before the effective moment, the consumer
    // then marks the notice expired (notice_enqueued_at NULL), and the fan-out finishes
    // after the moment. The guarded UPDATE must leave the column NULL.
    const row = await published();
    await seedCompanies();
    await t.db
      .update(legalVersions)
      .set({ noticeEnqueuedAt: null })
      .where(eq(legalVersions.id, row.id));
    const before = new Date(row.effectiveAt - 60_000);
    const after = new Date(row.effectiveAt + 1);
    let calls = 0;
    const clock = () => (++calls === 1 ? before : after);

    const res = await resend(row.id, { now: clock });
    expect(res.status).toBe(200);
    const [stored] = await t.db.select().from(legalVersions);
    expect(stored?.noticeEnqueuedAt).toBeNull();
    const audits = await resentAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.afterState).toMatchObject({ outcome_written: false });
  });

  it('re-enqueues only the companies not yet delivered', async () => {
    const row = await published();
    await seedCompanies();
    const ts = NOW.toISOString();
    await t.db.insert(legalNoticeDeliveries).values({
      legalVersionId: row.id,
      vendorId: V1,
      status: 'delivered',
      attempts: 1,
      createdAt: ts,
      updatedAt: ts,
    });
    const res = await resend(row.id);
    expect(res.status).toBe(200);
    expect(queuedVendorIds(res.legalQueue)).toEqual([V2]);
  });

  it('rolls the outcome back with its audit row when the audit insert fails', async () => {
    const row = await published();
    await seedCompanies();
    await t.run('DROP TABLE audit_log');
    const res = await resend(row.id, { now: new Date('2026-11-13T12:00:00.000Z') });
    expect(res.status).toBe(500);
    // The update did not land alone: the row still shows the publish's outcome.
    const [after] = await t.db.select().from(legalVersions);
    expect(after).toMatchObject({ noticeEnqueuedAt: NOW.toISOString(), noticeVendorCount: 0 });
  });
});

describe('GET /api/admin/legal-versions: notice counts', () => {
  it('counts the notice sends of the published row by outcome, and ignores duplicates', async () => {
    await putPdf();
    await post(body());
    const [row] = await t.db.select().from(legalVersions);
    const base = {
      notificationId: 'legal-terms-change',
      tier: 'staging',
      entityType: 'legal_version',
      entityId: row!.id,
    };
    await t.db.insert(notificationSends).values([
      { ...base, recipientHash: 'a', outcome: 'sent' },
      { ...base, recipientHash: 'b', outcome: 'sent' },
      { ...base, recipientHash: 'c', outcome: 'failed' },
      { ...base, recipientHash: 'd', outcome: 'suppressed' },
      { ...base, recipientHash: 'a', outcome: 'duplicate' },
      { ...base, entityId: 'other', recipientHash: 'e', outcome: 'sent' },
    ]);
    const res = await app(VT_UPCOMING).request(
      '/api/admin/legal-versions',
      {},
      envWith().env,
      fakeExecutionContext(),
    );
    const out = AdminLegalVersionsResponseSchema.parse(await res.json());
    expect(out.upcoming[0]?.notice_sends).toEqual({
      sent: 2,
      failed: 1,
      unknown: 0,
      suppressed: 1,
      skipped: 0,
    });
  });

  it('is null for an unpublished entry', async () => {
    const res = await app(VT_UPCOMING).request(
      '/api/admin/legal-versions',
      {},
      envWith().env,
      fakeExecutionContext(),
    );
    const out = AdminLegalVersionsResponseSchema.parse(await res.json());
    expect(out.upcoming[0]?.notice_sends).toBeNull();
    expect(out.upcoming[0]?.notice_deliveries).toBeNull();
  });

  it('carries the per-company delivery record of the published row', async () => {
    await putPdf();
    await seedCompanies();
    await post(body());
    const res = await app(VT_UPCOMING).request(
      '/api/admin/legal-versions',
      {},
      envWith().env,
      fakeExecutionContext(),
    );
    const out = AdminLegalVersionsResponseSchema.parse(await res.json());
    expect(out.upcoming[0]?.notice_deliveries).toEqual({
      total: 2,
      delivered: 0,
      pending: 2,
      not_reached: 0,
      not_reached_companies: [],
      delivered_to_check: 0,
      delivered_to_check_companies: [],
      stale_companies: [],
    });
  });
});

// ─── AECI-1637: the Terms of Service and the Privacy Policy ──────────────────────

describe('the reader documents (AECI-1637)', () => {
  const TERMS_KEY = 'legal/terms/v1.2.pdf';
  const READER_UPCOMING = {
    terms: { version: '1.2', effectiveOn: FAR_DAY },
    privacy: { version: '1.2', effectiveOn: FAR_DAY },
  } as unknown as Upcoming;
  const READER = '00000000-0000-4000-8000-000000000901';
  const BANNED = '00000000-0000-4000-8000-000000000902';
  const seedReaders = () =>
    t.db.insert(profiles).values([
      { id: READER, role: 'reviewer' },
      { id: BANNED, role: 'reviewer', bannedAt: '2026-01-01T00:00:00.000Z' },
    ]);
  const queuedProfileIds = (q: { sendBatch: { mock: { calls: unknown[][] } } }) =>
    q.sendBatch.mock.calls.flatMap(([m]) =>
      (m as { body: { kind: string; profileIds: string[] } }[]).flatMap((x) => {
        expect(x.body.kind).toBe('reader');
        return x.body.profileIds;
      }),
    );

  it('publishes a material Terms version and queues every unbanned account', async () => {
    await putPdf(PDF, TERMS_KEY);
    await seedReaders();
    const res = await post(body({ document: 'terms', version: '1.2', requires_acceptance: true }), {
      upcoming: READER_UPCOMING,
    });
    expect(res.status).toBe(201);
    expect(queuedProfileIds(res.legalQueue)).toEqual([ADMIN, READER]);
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({
      document: 'terms',
      version: '1.2',
      requiresAcceptance: true,
      pdfKey: TERMS_KEY,
      noticeEnqueuedAt: NOW.toISOString(),
      noticeVendorCount: 2,
    });
    expect(await publishedAudits()).toHaveLength(1);
  });

  it('a non-material Terms version sends nothing', async () => {
    await putPdf(PDF, TERMS_KEY);
    await seedReaders();
    const res = await post(body({ document: 'terms', version: '1.2', material: false }), {
      upcoming: READER_UPCOMING,
    });
    expect(res.status).toBe(201);
    expect(res.legalQueue.sendBatch).not.toHaveBeenCalled();
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ noticeEnqueuedAt: null, noticeVendorCount: null });
  });

  it('refuses requires_acceptance on a Privacy version (400) and writes nothing', async () => {
    await putPdf(PDF, 'legal/privacy/v1.2.pdf');
    const res = await post(
      body({ document: 'privacy', version: '1.2', requires_acceptance: true }),
      { upcoming: READER_UPCOMING },
    );
    await expectRefused(res, 400, ApiErrorCode.VALIDATION_FAILED);
  });

  it('never expedites a reader version, and applies the 30-day window', async () => {
    await putPdf(PDF, TERMS_KEY);
    const expedited = await post(
      body({ document: 'terms', version: '1.2', expedited_reason: 'law' }),
      { upcoming: READER_UPCOMING },
    );
    await expectRefused(expedited, 400, ApiErrorCode.VALIDATION_FAILED);
    const near = await post(body({ document: 'terms', version: '1.2' }), {
      upcoming: { terms: { version: '1.2', effectiveOn: NEAR_DAY } } as unknown as Upcoming,
      maps: LATER,
    });
    await expectRefused(near, 422, ApiErrorCode.LEGAL_NOTICE_WINDOW);
  });

  it('refuses a reader version that is not upcoming (422)', async () => {
    await putPdf(PDF, TERMS_KEY);
    const res = await post(body({ document: 'terms', version: '1.2' }), { upcoming: {} });
    await expectRefused(res, 422, ApiErrorCode.LEGAL_VERSION_NOT_UPCOMING);
  });

  it('the re-send skips delivered accounts and says "accounts" when it fails', async () => {
    await putPdf(PDF, TERMS_KEY);
    await seedReaders();
    const res = await post(body({ document: 'terms', version: '1.2' }), {
      upcoming: READER_UPCOMING,
    });
    const [row] = await t.db.select().from(legalVersions);
    expect(res.status).toBe(201);
    // The consumer delivered READER; ADMIN is still queued.
    await t.db
      .update(legalNoticeReaderDeliveries)
      .set({ status: 'delivered' })
      .where(eq(legalNoticeReaderDeliveries.profileId, READER));
    const { env, legalQueue } = envWith();
    const again = await app(READER_UPCOMING).request(
      `/api/admin/legal-versions/${row!.id}/notice`,
      { method: 'POST' },
      env,
      fakeExecutionContext(),
    );
    expect(again.status).toBe(200);
    expect(queuedProfileIds(legalQueue)).toEqual([ADMIN]);

    const down = envWith({ LEGAL_NOTICE_QUEUE: undefined }).env;
    const failed = await app(READER_UPCOMING).request(
      `/api/admin/legal-versions/${row!.id}/notice`,
      { method: 'POST' },
      down,
      fakeExecutionContext(),
    );
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as { error: { message: string } }).error.message).toMatch(
      /of 1 accounts\. Send it again\./,
    );
  });

  it('GET lists the reader entries with their current version and per-account record', async () => {
    await putPdf(PDF, TERMS_KEY);
    await seedReaders();
    await post(body({ document: 'terms', version: '1.2' }), { upcoming: READER_UPCOMING });
    const { env } = envWith();
    const res = await app(READER_UPCOMING).request('/api/admin/legal-versions', {}, env);
    const parsed = AdminLegalVersionsResponseSchema.parse(await res.json());
    expect(parsed.upcoming.map((e) => [e.document, e.current_version])).toEqual([
      ['terms', '1.1'],
      ['privacy', '1.1'],
    ]);
    const terms = parsed.upcoming[0]!;
    expect(terms.notice_deliveries).toMatchObject({ total: 2, pending: 2 });
    expect(terms.notice_sends).toEqual({
      sent: 0,
      failed: 0,
      unknown: 0,
      suppressed: 0,
      skipped: 0,
    });
    expect(parsed.upcoming[1]!.published).toBeNull();
  });
});

// ─── AECI-1969 (counsel Q68, ruling 54): the two policies ─────────────────────

describe('the two policies (AECI-1969)', () => {
  const POLICY_UPCOMING = {
    listing_accuracy: { version: '1.2', effectiveOn: FAR_DAY },
    review_guidelines: { version: '1.2', effectiveOn: FAR_DAY },
  } as unknown as Upcoming;
  const KEYS = {
    listing_accuracy: 'legal/listing-accuracy/v1.2.pdf',
    review_guidelines: 'legal/review-guidelines/v1.2.pdf',
  } as const;
  // AECI-2312 made Listing Accuracy Policy 1.1 current and AECI-2319 made Review Guidelines
  // 1.1 current, so the upcoming version of each here is 1.2.
  const VERSION = POLICY_UPCOMING as unknown as Record<string, { version: string }>;

  for (const document of ['listing_accuracy', 'review_guidelines'] as const) {
    it(`publishing ${document} queues the change notice once per claimed company, and a second run sends nothing`, async () => {
      await putPdf(PDF, KEYS[document]);
      await seedCompanies();
      const version = VERSION[document]!.version;
      const res = await post(body({ document, version }), { upcoming: POLICY_UPCOMING });
      expect(res.status).toBe(201);
      // The Vendor Terms audience: every company with an unbanned seat (V3's is banned).
      expect(queuedVendorIds(res.legalQueue)).toEqual([V1, V2]);
      const [row] = await t.db.select().from(legalVersions);
      expect(row).toMatchObject({
        document,
        version,
        material: true,
        requiresAcceptance: false,
        pdfKey: KEYS[document],
        noticeEnqueuedAt: NOW.toISOString(),
        noticeVendorCount: 2,
      });
      const deliveries = await t.db.select().from(legalNoticeDeliveries);
      expect(deliveries.map((d) => [d.vendorId, d.status]).sort()).toEqual([
        [V1, 'queued'],
        [V2, 'queued'],
      ]);

      // A second publish of the same version is refused and queues nothing.
      const again = await post(body({ document, version }), { upcoming: POLICY_UPCOMING });
      expect(again.status).toBe(409);
      expect(await codeOf(again)).toBe(ApiErrorCode.LEGAL_VERSION_EXISTS);
      expect(again.legalQueue.sendBatch).not.toHaveBeenCalled();

      // Once the consumer delivered both, a re-send queues nobody.
      await t.db.update(legalNoticeDeliveries).set({ status: 'delivered' });
      const { env, legalQueue } = envWith();
      const resent = await app(POLICY_UPCOMING).request(
        `/api/admin/legal-versions/${row!.id}/notice`,
        { method: 'POST' },
        env,
        fakeExecutionContext(),
      );
      expect(resent.status).toBe(200);
      expect(legalQueue.sendBatch).not.toHaveBeenCalled();
    });
  }

  it('refuses a non-material or acceptance-needing policy version (400), writing nothing', async () => {
    await putPdf(PDF, KEYS.listing_accuracy);
    const notMaterial = await post(
      body({ document: 'listing_accuracy', version: '1.2', material: false }),
      { upcoming: POLICY_UPCOMING },
    );
    await expectRefused(notMaterial, 400, ApiErrorCode.VALIDATION_FAILED);
    const accept = await post(
      body({ document: 'listing_accuracy', version: '1.2', requires_acceptance: true }),
      { upcoming: POLICY_UPCOMING },
    );
    await expectRefused(accept, 400, ApiErrorCode.VALIDATION_FAILED);
  });

  it('applies the 30-day window to a later policy version, and lets an expedited one in sooner', async () => {
    await putPdf(PDF, KEYS.review_guidelines);
    // AECI-2478: a policy has no effective-day map, so an earlier published row is what
    // makes 1.2 a later version.
    await putPdf(PDF, 'legal/review-guidelines/v1.1.pdf');
    const first = await post(body({ document: 'review_guidelines', version: '1.1' }), {
      upcoming: {
        review_guidelines: { version: '1.1', effectiveOn: FAR_DAY },
      } as unknown as Upcoming,
    });
    expect(first.status).toBe(201);
    const near = {
      review_guidelines: { version: '1.2', effectiveOn: NEAR_DAY },
    } as unknown as Upcoming;
    const refused = await post(body({ document: 'review_guidelines', version: '1.2' }), {
      upcoming: near,
    });
    expect(refused.status).toBe(422);
    expect(await codeOf(refused)).toBe(ApiErrorCode.LEGAL_NOTICE_WINDOW);
    expect((await t.db.select().from(legalVersions)).map((r) => r.version)).toEqual(['1.1']);
    const ok = await post(
      body({ document: 'review_guidelines', version: '1.2', expedited_reason: 'error' }),
      { upcoming: near },
    );
    expect(ok.status).toBe(201);
    const row = (await t.db.select().from(legalVersions)).find((r) => r.version === '1.2');
    expect(row?.expeditedReason).toBe('error');
    expect(row?.shortWindowReason).toBeNull();
  });

  it('GET lists the policy entries with their build version as the one they replace', async () => {
    const { env } = envWith();
    const res = await app(POLICY_UPCOMING).request('/api/admin/legal-versions', {}, env);
    const parsed = AdminLegalVersionsResponseSchema.parse(await res.json());
    expect(parsed.upcoming.map((e) => [e.document, e.current_version])).toEqual([
      ['listing_accuracy', '1.1'],
      ['review_guidelines', '1.1'],
    ]);
  });
});

describe("a document's first version (AECI-2478, ruling 97)", () => {
  /** The day after NOW: its moment is exactly 24 hours away. */
  const TOMORROW = '2026-11-13';
  const VT_TOMORROW: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: TOMORROW } };
  const VT_15_TOMORROW: Upcoming = { vendor_terms: { version: '1.5', effectiveOn: TOMORROW } };

  it('publishes a first version dated tomorrow, records its own reason and still emails', async () => {
    await putPdf();
    await seedCompanies();
    const res = await post(body({ requires_acceptance: true }), { upcoming: VT_TOMORROW });
    expect(res.status).toBe(201);
    const out = PublishLegalVersionResponseSchema.parse(await res.json());
    expect(out.legal_version).toMatchObject({
      effective_at: '2026-11-13T12:00:00.000Z',
      short_window_reason: 'first_version',
      expedited_reason: null,
    });
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ shortWindowReason: 'first_version', expeditedReason: null });
    const [audit] = await publishedAudits();
    expect(audit?.afterState).toMatchObject({
      short_window_reason: 'first_version',
      expedited_reason: null,
    });
    // Ruling 62: every Vendor Terms version sends the change email, the first one included.
    expect(queuedVendorIds(res.legalQueue)).toEqual([V1, V2]);
  });

  it('never records a first version as expedited, even when a reason was sent', async () => {
    await putPdf();
    const res = await post(body({ expedited_reason: 'law' }), { upcoming: VT_TOMORROW });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ shortWindowReason: 'first_version', expeditedReason: null });
  });

  it('accepts any future moment: published at 11:59:59 UTC for noon the same day', async () => {
    await putPdf();
    const today: Upcoming = { vendor_terms: { version: '1.4', effectiveOn: '2026-11-12' } };
    const res = await post(body(), { upcoming: today, now: new Date(NOW.getTime() - 1000) });
    expect(res.status).toBe(201);
  });

  it('still refuses a moment that has passed or is now (reason passed)', async () => {
    await putPdf();
    for (const day of ['2026-11-01', '2026-11-12']) {
      const res = await post(body(), {
        upcoming: { vendor_terms: { version: '1.4', effectiveOn: day } },
      });
      await expectRefused(res, 422, ApiErrorCode.LEGAL_NOTICE_WINDOW);
      const out = (await res.json()) as { error: { details: { reason: string } } };
      expect(out.error.details.reason).toBe('passed');
    }
  });

  it('records no reason on a first version that gave the full 30 days', async () => {
    await putPdf();
    expect((await post(body())).status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ shortWindowReason: null, expeditedReason: null });
  });

  it('refuses a second version dated tomorrow while the first is still pending', async () => {
    await putPdf();
    await putPdf(PDF, 'legal/vendor-terms/v1.5.pdf');
    expect((await post(body(), { upcoming: VT_TOMORROW })).status).toBe(201);
    // The upcoming entry moved on to 1.5 before 1.4 took effect: 1.4 was still published,
    // so 1.5 is a later version and keeps the 30-day window.
    const second = await post(body({ version: '1.5' }), { upcoming: VT_15_TOMORROW });
    expect(second.status).toBe(422);
    const out = (await second.json()) as { error: { code: string; details: { reason: string } } };
    expect(out.error.code).toBe(ApiErrorCode.LEGAL_NOTICE_WINDOW);
    expect(out.error.details.reason).toBe('too_soon');
    expect((await t.db.select().from(legalVersions)).map((r) => r.version)).toEqual(['1.4']);
  });

  it('refuses a second version dated tomorrow once the first is in force', async () => {
    await putPdf();
    await putPdf(PDF, 'legal/vendor-terms/v1.5.pdf');
    expect((await post(body(), { upcoming: VT_TOMORROW })).status).toBe(201);
    const later = new Date('2026-11-20T12:00:00.000Z');
    const second = await post(body({ version: '1.5' }), {
      upcoming: { vendor_terms: { version: '1.5', effectiveOn: '2026-11-21' } },
      now: later,
    });
    expect(second.status).toBe(422);
    expect(await codeOf(second)).toBe(ApiErrorCode.LEGAL_NOTICE_WINDOW);
  });

  it('a document with a dated build version is not on its first version', async () => {
    await putPdf();
    const res = await post(body(), { upcoming: VT_TOMORROW, maps: LATER });
    await expectRefused(res, 422, ApiErrorCode.LEGAL_NOTICE_WINDOW);
  });

  it("another document's row does not count", async () => {
    await putPdf();
    await putPdf(PDF, 'legal/terms/v1.2.pdf');
    const both = {
      ...VT_TOMORROW,
      terms: { version: '1.2', effectiveOn: TOMORROW },
    } as unknown as Upcoming;
    expect(
      (await post(body({ document: 'terms', version: '1.2' }), { upcoming: both })).status,
    ).toBe(201);
    expect((await post(body(), { upcoming: both })).status).toBe(201);
  });

  it('a first Managed Plan Agreement version dated tomorrow still needs acceptance (AECI-2431)', async () => {
    await putPdf(PDF, 'legal/managed-plan-agreement/v1.2.pdf');
    const mp: Upcoming = { managed_plan: { version: '1.2', effectiveOn: TOMORROW } };
    await expectRefused(
      await post(body({ document: 'managed_plan', version: '1.2' }), { upcoming: mp }),
      400,
      ApiErrorCode.VALIDATION_FAILED,
    );
    const res = await post(
      body({ document: 'managed_plan', version: '1.2', requires_acceptance: true }),
      { upcoming: mp },
    );
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(legalVersions);
    expect(row).toMatchObject({ requiresAcceptance: true, shortWindowReason: 'first_version' });
  });

  it('GET says whether each entry is a first version, and keeps it once published', async () => {
    await putPdf();
    const { env } = envWith();
    const list = async (upcoming: Upcoming, maps?: LegalInForceMaps) =>
      AdminLegalVersionsResponseSchema.parse(
        await (
          await app(upcoming, t.factory, NOW, maps).request('/api/admin/legal-versions', {}, env)
        ).json(),
      ).upcoming.map((e) => [e.version, e.first_version, e.published?.short_window_reason ?? null]);
    expect(await list(VT_TOMORROW)).toEqual([['1.4', true, null]]);
    expect(await list(VT_TOMORROW, LATER)).toEqual([['1.4', false, null]]);
    expect((await post(body(), { upcoming: VT_TOMORROW })).status).toBe(201);
    expect(await list(VT_TOMORROW)).toEqual([['1.4', true, 'first_version']]);
    expect(await list(VT_15_TOMORROW)).toEqual([['1.5', false, null]]);
  });
});
