/**
 * `GET /api/admin/vendors/:id/billing` (AECI-1372, E4.3) over the in-memory D1, the
 * handler mounted bare. The `requireAdmin()` cells (401, 403, banned) are in
 * `admin-panel.authz-matrix.spec.ts`. The registration describe mounts the REAL Worker
 * to prove no rate limiter sits on the route.
 *
 * `PUT /api/admin/vendors/:id/billing/email` (AECI-1381) is the last describe, also
 * mounted bare. Its guard and limiter cells are in
 * `admin-vendors-billing-email.registration.spec.ts`.
 */

import {
  ADMIN_BILLING_LICENSES_MAX,
  AdminUpdateBillingEmailResponseSchema,
  AdminVendorBillingResponseSchema,
  ApiErrorCode,
  LEGAL_AGREEMENT_CURRENT_VERSIONS,
  type AdminVendorBillingResponse,
} from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  agreementAcceptances,
  billingAccounts,
  legalNoticeDeliveries,
  legalVersions,
  licenseGrants,
  licenseReleaseRequests,
  licenses,
  products,
  profiles,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import worker from '../index';
import { agreementAcceptanceStatements } from '../lib/agreement-acceptances';
import type { BatchTuple } from '../lib/audit';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { seedBillingAccount, seedLicense } from '../test/licenses';
import { wrappedFactory } from '../test/racing-factory';
import type { DbFactory } from '../lib/handler-utils';
import type { FetchAuthEmails } from './admin-vendors';
import {
  createAdminUpdateBillingEmailHandler,
  createAdminVendorBillingHandler,
} from './admin-vendors-billing';
import { runBatch } from '../db/batch';
import { batchSpy as spyOnBatches, batchesSql } from '../test/batch-spy';

vi.mock('../db/batch', async (importOriginal) =>
  (await import('../test/batch-spy')).spiedBatchModule(await importOriginal()),
);

const ADMIN_USER = '00000000-0000-4000-8000-000000000105';

// Only the registration describe goes through `requireAdmin`; the handler specs mount
// the handler bare.
vi.mock('../lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/authz')>();
  const stub =
    (): MiddlewareHandler<{ Bindings: Env; Variables: AuthzVariables }> => async (c, next) => {
      c.set('auth', {
        userId: ADMIN_USER,
        email: 'admin@example.test',
        role: 'admin',
      } as AuthzVariables['auth']);
      await next();
    };
  return { ...actual, requireAdmin: stub };
});

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VENDOR = uuid(1);
const OTHER_VENDOR = uuid(2);
const NO_ACCOUNT_VENDOR = uuid(3);
const OWNER = uuid(500);
const BANNED_OWNER = uuid(501);
const MEMBER = uuid(502);
const PRODUCT = uuid(700);

let t: TestDb;
let fetchEmails: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  t = await makeTestDb();
  fetchEmails = vi.fn(async (_env: Env, ids: readonly string[]) => ({
    available: true,
    reason: 'ok' as const,
    emails: new Map(ids.map((id) => [id, `seat-${id.slice(-3)}@acme.example`])),
  }));
  await t.db.insert(vendors).values([
    { id: VENDOR, slug: 'acme', companyName: 'Acme' },
    { id: OTHER_VENDOR, slug: 'globex', companyName: 'Globex' },
    { id: NO_ACCOUNT_VENDOR, slug: 'initech', companyName: 'Initech' },
  ]);
  await t.db.insert(products).values({ id: PRODUCT, slug: 'acme-build', name: 'Acme Build' });
  await t.db.insert(profiles).values([
    { id: OWNER, role: 'vendor_admin', vendorId: VENDOR, seatOwner: true, displayName: 'Olive' },
    {
      id: BANNED_OWNER,
      role: 'vendor_admin',
      vendorId: VENDOR,
      seatOwner: true,
      bannedAt: '2026-10-01T00:00:00.000Z',
    },
    // A seat that joined by invite: not an owner, so not on the Billing tab.
    { id: MEMBER, role: 'vendor_admin', vendorId: VENDOR, seatOwner: false },
  ]);
});
afterEach(() => t.dispose());

async function call(vendorId: string, emails: FetchAuthEmails = fetchEmails as never) {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.get('/api/admin/vendors/:id/billing', createAdminVendorBillingHandler(t.factory, emails));
  const res = await app.fetch(
    new Request(`http://x/api/admin/vendors/${vendorId}/billing`),
    TEST_ENV,
    fakeExecutionContext(),
  );
  return { status: res.status, headers: res.headers, body: (await res.json()) as never };
}

describe('GET /api/admin/vendors/:id/billing', () => {
  it('links the Stripe customer to its Dashboard page in test mode off production (AECI-1951)', async () => {
    const accountId = await seedBillingAccount(t.db, VENDOR);
    await t.db
      .update(billingAccounts)
      .set({ stripeCustomerId: 'cus_ABC' })
      .where(eq(billingAccounts.id, accountId));
    const { body } = await call(VENDOR);
    const parsed = AdminVendorBillingResponseSchema.parse(body);
    expect(parsed.billing_account?.stripe_customer_id).toBe('cus_ABC');
    expect(parsed.billing_account?.stripe_dashboard_url).toBe(
      'https://dashboard.stripe.com/test/customers/cus_ABC',
    );
  });

  it('returns the account, owner seats, every license, and the acceptances', async () => {
    const accountId = await seedBillingAccount(t.db, VENDOR);
    await t.db
      .update(billingAccounts)
      .set({ billingEmail: 'billing@acme.example' })
      .where(eq(billingAccounts.id, accountId));
    const ended = await seedLicense(t.db, VENDOR, {
      productId: PRODUCT,
      endedAt: '2026-06-01T00:00:00.000Z',
      endReason: 'revoked',
    });
    const assigned = await seedLicense(t.db, VENDOR, {
      productId: PRODUCT,
      source: 'invoice',
      endsAt: '2027-06-30',
    });
    const flagged = await seedLicense(t.db, VENDOR, { endsAt: '2027-06-30' });
    await t.db
      .update(licenses)
      .set({ cancelAtTermEnd: true, cancelReason: 'vendor-banned', reference: 'PO-1' })
      .where(eq(licenses.id, flagged));
    // Another vendor's license never leaks in.
    await seedLicense(t.db, OTHER_VENDOR);

    const acceptance = agreementAcceptanceStatements(t.db, {
      document: 'vendor_terms',
      version: LEGAL_AGREEMENT_CURRENT_VERSIONS.vendor_terms,
      source: 'claim',
      email: 'olive@acme.example',
      vendorId: VENDOR,
      acceptedAt: '2026-10-01T00:00:00.000Z',
      requestHeaders: new Headers({ 'cf-connecting-ip': '203.0.113.7' }),
      actorType: 'user',
    });
    await runBatch(t.db, [...acceptance.stmts] as BatchTuple);
    const auditBefore = (await t.db.select().from(auditLog)).length;

    const { status, headers, body } = await call(VENDOR);
    expect(status).toBe(200);
    expect(headers.get('Cache-Control')).toBe('private, no-store');
    const parsed: AdminVendorBillingResponse = AdminVendorBillingResponseSchema.parse(body);

    expect(parsed.vendor_id).toBe(VENDOR);
    expect(parsed.billing_account).toMatchObject({
      id: accountId,
      billing_email: 'billing@acme.example',
      stripe_customer_id: null,
      stripe_dashboard_url: null,
      seat_emails_available: true,
    });
    expect(parsed.billing_account?.owner_seats).toEqual([
      { user_id: OWNER, display_name: 'Olive', email: 'seat-500@acme.example', banned: false },
      { user_id: BANNED_OWNER, display_name: null, email: 'seat-501@acme.example', banned: true },
    ]);

    // Live first in creation order, then ended.
    expect(parsed.licenses.map((l) => l.id)).toEqual([assigned, flagged, ended]);
    expect(parsed.licenses[0]).toMatchObject({
      source: 'invoice',
      live: true,
      ends_at: '2027-06-30',
      assigned_product: { id: PRODUCT, slug: 'acme-build', name: 'Acme Build' },
      cancel_at_term_end: false,
    });
    expect(parsed.licenses[1]).toMatchObject({
      assigned_product: null,
      cancel_at_term_end: true,
      cancel_reason: 'vendor-banned',
      reference: 'PO-1',
    });
    // An ended license keeps its product as history.
    expect(parsed.licenses[2]).toMatchObject({
      live: false,
      end_reason: 'revoked',
      assigned_product: { id: PRODUCT },
    });
    expect(parsed.licenses_truncated).toBe(false);

    expect(parsed.acceptances).toHaveLength(1);
    expect(parsed.acceptances[0]).toMatchObject({
      id: acceptance.acceptanceId,
      ip: '203.0.113.7',
    });
    expect(parsed.release_requests).toEqual([]);

    // A read writes no audit row.
    expect((await t.db.select().from(auditLog)).length).toBe(auditBefore);
  });

  // AECI-1615: every grant, pending first, with the activating acceptance's method.
  it('lists the grants, pending first, with the method of the acceptance that activated one', async () => {
    const account = await seedBillingAccount(t.db, VENDOR);
    await t.db.insert(agreementAcceptances).values({
      id: uuid(950),
      document: 'managed_plan',
      version: '1.1',
      source: 'grant',
      method: 'signed_deal',
      email: 'cfo@acme.example',
      vendorId: VENDOR,
      billingAccountId: account,
      licenseGrantId: uuid(901),
      acceptedAt: '2026-11-03T00:00:00.000Z',
    });
    const base = {
      billingAccountId: account,
      vendorId: VENDOR,
      kind: 'grant',
      source: 'complimentary',
      quantity: 1,
      endsAt: '2027-06-30T00:00:00.000Z',
      termsVersion: '1.1',
    };
    await t.db.insert(licenseGrants).values([
      {
        ...base,
        id: uuid(901),
        status: 'accepted',
        acceptanceId: uuid(950),
        createdAt: '2026-11-03T00:00:00.000Z',
      },
      {
        ...base,
        id: uuid(902),
        status: 'pending_acceptance',
        createdAt: '2026-11-01T00:00:00.000Z',
      },
      {
        ...base,
        id: uuid(903),
        status: 'withdrawn',
        withdrawReason: 'Wrong vendor.',
        createdAt: '2026-11-02T00:00:00.000Z',
      },
    ]);
    const parsed = AdminVendorBillingResponseSchema.parse((await call(VENDOR)).body);
    expect(parsed.grants.map((g) => g.id)).toEqual([uuid(902), uuid(901), uuid(903)]);
    expect(parsed.grants[1]).toMatchObject({
      status: 'accepted',
      acceptance_method: 'signed_deal',
    });
    expect(parsed.grants[2]).toMatchObject({
      withdraw_reason: 'Wrong vendor.',
      acceptance_method: null,
    });
    expect(parsed.grants_truncated).toBe(false);
    expect(parsed.acceptances[0]).toMatchObject({
      method: 'signed_deal',
      license_grant_id: uuid(901),
    });
  });

  it('answers 200 with billing_account null for a vendor with no account', async () => {
    const { status, body } = await call(NO_ACCOUNT_VENDOR);
    expect(status).toBe(200);
    expect(AdminVendorBillingResponseSchema.parse(body)).toEqual({
      vendor_id: NO_ACCOUNT_VENDOR,
      legal_name: null,
      billing_account: null,
      licenses: [],
      licenses_truncated: false,
      acceptances: [],
      acceptances_truncated: false,
      release_requests: [],
      grants: [],
      grants_truncated: false,
      policy_versions: [
        expect.objectContaining({ policy: 'listing_accuracy', version: null, basis: 'none' }),
        expect.objectContaining({ policy: 'review_guidelines', version: null, basis: 'none' }),
      ],
    });
    // No account to show seats on: GoTrue is not asked.
    expect(fetchEmails).not.toHaveBeenCalled();
  });

  it('reports the email lookup as unavailable without failing the read', async () => {
    await seedBillingAccount(t.db, VENDOR);
    const down: FetchAuthEmails = async () => ({
      available: false,
      reason: 'no_credentials',
      emails: new Map(),
    });
    const { status, body } = await call(VENDOR, down);
    expect(status).toBe(200);
    const parsed = AdminVendorBillingResponseSchema.parse(body);
    expect(parsed.billing_account?.seat_emails_available).toBe(false);
    expect(parsed.billing_account?.owner_seats.every((s) => s.email === null)).toBe(true);
  });

  it('caps the license list and says so', async () => {
    const accountId = await seedBillingAccount(t.db, VENDOR);
    const rows = Array.from({ length: ADMIN_BILLING_LICENSES_MAX + 1 }, (_, i) => ({
      id: `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`,
      billingAccountId: accountId,
      source: 'complimentary',
      startsAt: '2026-01-01T00:00:00.000Z',
    }));
    for (let i = 0; i < rows.length; i += 50) {
      await t.db.insert(licenses).values(rows.slice(i, i + 50));
    }
    const { body } = await call(VENDOR);
    const parsed = AdminVendorBillingResponseSchema.parse(body);
    expect(parsed.licenses).toHaveLength(ADMIN_BILLING_LICENSES_MAX);
    expect(parsed.licenses_truncated).toBe(true);
  });

  it("lists the vendor's early-unassign requests, open first, then newest (AECI-1373)", async () => {
    const accountId = await seedBillingAccount(t.db, VENDOR);
    const licenseId = await seedLicense(t.db, VENDOR, { productId: PRODUCT });
    const otherLicense = await seedLicense(t.db, OTHER_VENDOR);
    const otherAccount = await seedBillingAccount(t.db, OTHER_VENDOR);
    const base = { licenseId, vendorId: VENDOR, billingAccountId: accountId, reason: 'Retired' };
    await t.db.insert(licenseReleaseRequests).values([
      {
        ...base,
        id: uuid(800),
        status: 'declined',
        decisionNote: 'Not yet.',
        decidedBy: ADMIN_USER,
        decidedAt: '2026-10-03T00:00:00.000Z',
        createdAt: '2026-10-02T00:00:00.000Z',
      },
      {
        ...base,
        id: uuid(801),
        status: 'approved',
        createdAt: '2026-10-04T00:00:00.000Z',
      },
      {
        ...base,
        id: uuid(802),
        productId: PRODUCT,
        requestedBy: OWNER,
        status: 'open',
        createdAt: '2026-10-01T00:00:00.000Z',
      },
      // Another vendor's request never leaks in.
      {
        id: uuid(803),
        licenseId: otherLicense,
        vendorId: OTHER_VENDOR,
        billingAccountId: otherAccount,
        reason: 'Theirs',
      },
    ]);

    const { body } = await call(VENDOR);
    const parsed = AdminVendorBillingResponseSchema.parse(body);
    expect(parsed.release_requests.map((r) => r.id)).toEqual([uuid(802), uuid(801), uuid(800)]);
    expect(parsed.release_requests[0]).toMatchObject({
      status: 'open',
      license_id: licenseId,
      product: { id: PRODUCT, slug: 'acme-build', name: 'Acme Build' },
      requested_by: OWNER,
      reason: 'Retired',
      license: { assigned_product_id: PRODUCT, ended_at: null },
    });
    expect(parsed.release_requests[2]).toMatchObject({
      status: 'declined',
      decision_note: 'Not yet.',
      decided_by: ADMIN_USER,
    });
  });

  it('404s an unknown vendor', async () => {
    const { status, body } = await call(uuid(999));
    expect(status).toBe(404);
    expect((body as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });
});

// AECI-1969 (counsel Q68, ruling 54): which policy version the company is on.
describe('GET /api/admin/vendors/:id/billing: policy_versions', () => {
  const MOMENT = Date.parse('2027-01-15T12:00:00.000Z');
  async function callAt(nowMs: number) {
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.get(
      '/api/admin/vendors/:id/billing',
      createAdminVendorBillingHandler(t.factory, fetchEmails as never, () => new Date(nowMs)),
    );
    const res = await app.fetch(
      new Request(`http://x/api/admin/vendors/${VENDOR}/billing`),
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(200);
    return AdminVendorBillingResponseSchema.parse(await res.json()).policy_versions;
  }
  const version = (id: string, document: string) => ({
    id,
    document,
    version: '1.1',
    effectiveAt: MOMENT,
    summaryJson: '["A change."]',
    material: true,
    requiresAcceptance: false,
    pdfKey: `legal/${document}/v1.1.pdf`,
    pdfSha256: 'a'.repeat(64),
    pdfBytes: 10,
    publishedBy: ADMIN_USER,
    publishedAt: '2026-12-01T00:00:00.000Z',
  });

  it('is the claim version, then moves only where the email reached the company', async () => {
    await t.db.insert(agreementAcceptances).values({
      id: uuid(960),
      document: 'vendor_terms',
      version: LEGAL_AGREEMENT_CURRENT_VERSIONS.vendor_terms,
      source: 'claim',
      email: 'olive@acme.example',
      vendorId: VENDOR,
      acceptedAt: '2026-11-20T00:00:00.000Z',
      listingAccuracyVersion: '1.0',
      reviewGuidelinesVersion: '1.0',
    });
    await t.db
      .insert(legalVersions)
      .values([version(uuid(970), 'listing_accuracy'), version(uuid(971), 'review_guidelines')]);
    const ts = '2026-12-02T00:00:00.000Z';
    await t.db.insert(legalNoticeDeliveries).values([
      {
        legalVersionId: uuid(970),
        vendorId: VENDOR,
        status: 'delivered',
        createdAt: ts,
        updatedAt: ts,
      },
      {
        legalVersionId: uuid(971),
        vendorId: VENDOR,
        status: 'dropped',
        createdAt: ts,
        updatedAt: ts,
      },
      // Another company's delivery never counts for this one.
      {
        legalVersionId: uuid(971),
        vendorId: OTHER_VENDOR,
        status: 'delivered',
        createdAt: ts,
        updatedAt: ts,
      },
    ]);

    const before = await callAt(MOMENT - 1);
    expect(before.map((p) => [p.policy, p.version, p.basis, p.upcoming?.delivered])).toEqual([
      ['listing_accuracy', '1.0', 'acceptance', true],
      ['review_guidelines', '1.0', 'acceptance', false],
    ]);

    const after = await callAt(MOMENT);
    expect(after[0]).toMatchObject({
      policy: 'listing_accuracy',
      version: '1.1',
      basis: 'notice',
      since: new Date(MOMENT).toISOString(),
      notice_delivered_at: ts,
      missed_versions: [],
    });
    expect(after[1]).toMatchObject({
      policy: 'review_guidelines',
      version: '1.0',
      basis: 'acceptance',
      missed_versions: ['1.1'],
    });
  });

  it('reads a later portal acceptance of the Vendor Terms, and skips a claim that recorded none', async () => {
    const row = (id: string, source: string, acceptedAt: string, la?: string) => ({
      id,
      document: 'vendor_terms',
      version: LEGAL_AGREEMENT_CURRENT_VERSIONS.vendor_terms,
      source,
      email: 'olive@acme.example',
      vendorId: VENDOR,
      acceptedAt,
      ...(la ? { listingAccuracyVersion: la, reviewGuidelinesVersion: '1.0' } : {}),
    });
    await t.db.insert(agreementAcceptances).values([
      row(uuid(961), 'claim', '2026-11-20T00:00:00.000Z', '1.0'),
      row(uuid(962), 'portal', '2027-02-01T00:00:00.000Z', '1.1'),
      // Newest, but it recorded no policy version (older than the columns).
      row(uuid(963), 'claim', '2027-03-01T00:00:00.000Z'),
    ]);
    const out = await callAt(MOMENT);
    expect(out[0]).toMatchObject({
      version: '1.1',
      basis: 'acceptance',
      since: '2027-02-01T00:00:00.000Z',
    });
  });

  it('says nothing is recorded for a company with no claim and no notice', async () => {
    const out = await callAt(MOMENT);
    expect(out.map((p) => [p.policy, p.version, p.basis])).toEqual([
      ['listing_accuracy', null, 'none'],
      ['review_guidelines', null, 'none'],
    ]);
  });
});

describe('GET /api/admin/vendors/:id/billing registration', () => {
  it('is never rate-limited', async () => {
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: false };
      },
    } as RateLimit;
    const res = await worker.fetch(
      new Request(`https://api/api/admin/vendors/${VENDOR}/billing`, {
        headers: { authorization: 'Bearer test' },
      }),
      { ENV: 'staging', WRITE_RATE_LIMIT: limiter } as Env,
      fakeExecutionContext(),
    );
    // No D1 binding here, so the handler itself fails. What matters is that the
    // limiter was never asked.
    expect(res.status).not.toBe(429);
    expect(res.status).not.toBe(404);
    expect(keys).toEqual([]);
  });
});

// ─── PUT /api/admin/vendors/:id/billing/email (AECI-1381) ────────────────────

describe('PUT /api/admin/vendors/:id/billing/email', () => {
  // `audit_log.actor_id` references `profiles`, and a real admin always has a row.
  beforeEach(async () => {
    await t.db.insert(profiles).values({ id: ADMIN_USER, role: 'admin' });
  });

  async function put(vendorId: string, payload: unknown, factory: DbFactory = t.factory) {
    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.use('*', async (c, next) => {
      c.set('auth', {
        userId: ADMIN_USER,
        email: 'admin@example.test',
        role: 'admin',
      } as AuthzVariables['auth']);
      await next();
    });
    app.put('/api/admin/vendors/:id/billing/email', createAdminUpdateBillingEmailHandler(factory));
    const res = await app.fetch(
      new Request(`http://x/api/admin/vendors/${vendorId}/billing/email`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      TEST_ENV,
      fakeExecutionContext(),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }

  const stored = async (id: string) =>
    (await t.db.select().from(billingAccounts).where(eq(billingAccounts.id, id)))[0]!.billingEmail;

  async function setStored(id: string, email: string | null) {
    await t.db
      .update(billingAccounts)
      .set({ billingEmail: email, updatedAt: '2026-01-01T00:00:00.000Z' })
      .where(eq(billingAccounts.id, id));
  }

  it('sets the address in one batch: the UPDATE and one admin audit row', async () => {
    const account = await seedBillingAccount(t.db, VENDOR);
    await seedLicense(t.db, VENDOR, { endsAt: '2099-01-01' });
    const spy = spyOnBatches(runBatch);
    const capturing = t.factory;

    const { status, body } = await put(VENDOR, { billing_email: 'ap@acme.example' }, capturing);

    expect(status).toBe(200);
    expect(AdminUpdateBillingEmailResponseSchema.parse(body)).toEqual({
      billing_account: { id: account, billing_email: 'ap@acme.example' },
    });
    expect(await stored(account)).toBe('ap@acme.example');

    const sqls = batchesSql(spy);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toHaveLength(2);
    expect(sqls[0]![0]).toMatch(/^update "billing_accounts"/);
    expect(sqls[0]![1]).toMatch(/^insert into "audit_log"/);

    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing_account.email_changed',
      entityType: 'billing_account',
      entityId: account,
      actorId: ADMIN_USER,
      actorType: 'admin',
      vendorId: VENDOR,
      vendorTier: 'verified',
      vendorEntitlementStatus: 'active',
    });
    expect(audits[0]!.beforeState).toEqual({ billing_email: null });
    expect(audits[0]!.afterState).toEqual({ billing_email: 'ap@acme.example' });
    expect(audits[0]!.metadata).toMatchObject({ source: 'admin-vendors-billing' });
  });

  it('lower-cases and trims the address', async () => {
    const account = await seedBillingAccount(t.db, VENDOR);
    const { status, body } = await put(VENDOR, { billing_email: '  AP@Acme.EXAMPLE ' });
    expect(status).toBe(200);
    expect(body.billing_account.billing_email).toBe('ap@acme.example');
    expect(await stored(account)).toBe('ap@acme.example');
  });

  it('clears the address on null', async () => {
    const account = await seedBillingAccount(t.db, VENDOR);
    await setStored(account, 'ap@acme.example');

    const { status, body } = await put(VENDOR, { billing_email: null });
    expect(status).toBe(200);
    expect(body.billing_account.billing_email).toBeNull();
    expect(await stored(account)).toBeNull();
    const audits = await t.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.beforeState).toEqual({ billing_email: 'ap@acme.example' });
    expect(audits[0]!.afterState).toEqual({ billing_email: null });
  });

  it('an unchanged address answers 200 and writes nothing', async () => {
    const account = await seedBillingAccount(t.db, VENDOR);
    await setStored(account, 'ap@acme.example');
    let batches = 0;
    const counting = wrappedFactory(t.factory, (_attempt, run) => {
      batches += 1;
      return run();
    });

    const { status, body } = await put(VENDOR, { billing_email: 'AP@acme.example' }, counting);
    expect(status).toBe(200);
    expect(body.billing_account.billing_email).toBe('ap@acme.example');
    expect(batches).toBe(0);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    const [row] = await t.db.select().from(billingAccounts).where(eq(billingAccounts.id, account));
    expect(row!.updatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it.each([
    ['an invalid address', { billing_email: 'not-an-email' }],
    ['a missing field', {}],
    ['an unknown key', { billing_email: 'ap@acme.example', extra: true }],
  ])('rejects %s with 400 VALIDATION_FAILED', async (_label, payload) => {
    const account = await seedBillingAccount(t.db, VENDOR);
    const { status, body } = await put(VENDOR, payload);
    expect(status).toBe(400);
    expect(body.error.code).toBe(ApiErrorCode.VALIDATION_FAILED);
    expect(await stored(account)).toBeNull();
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('404s an unknown vendor', async () => {
    const { status, body } = await put(uuid(999), { billing_email: 'ap@acme.example' });
    expect(status).toBe(404);
    expect(body.error.code).toBe(ApiErrorCode.NOT_FOUND);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('404s a vendor with no billing account', async () => {
    const { status, body } = await put(NO_ACCOUNT_VENDOR, { billing_email: 'ap@acme.example' });
    expect(status).toBe(404);
    expect(body.error.code).toBe(ApiErrorCode.NOT_FOUND);
    expect(await t.db.select().from(billingAccounts)).toHaveLength(0);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('touches only the named vendor’s account', async () => {
    const ours = await seedBillingAccount(t.db, VENDOR);
    const theirs = await seedBillingAccount(t.db, OTHER_VENDOR);
    await put(VENDOR, { billing_email: 'ap@acme.example' });
    expect(await stored(ours)).toBe('ap@acme.example');
    expect(await stored(theirs)).toBeNull();
  });
});
