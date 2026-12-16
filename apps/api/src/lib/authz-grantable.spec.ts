/**
 * The seat-grant seam (AECI-2405, plan P3/P5): `assertGrantableAccount` in
 * `lib/authz.ts`, over one real D1 and an injected login check.
 *
 *  - clean → a `GrantableAccount` for the target, nothing written;
 *  - unproven → 403 `ACCOUNT_LOGIN_UNVERIFIED`, exactly one `vendor_seat.grant_refused`
 *    audit row, the operator alert queued, nothing else written;
 *  - unavailable → 503 `DEPENDENCY_FAILURE`, no audit row, no alert.
 */

import { ApiErrorCode } from '@aeci/shared';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditLog, profiles, vendors } from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { TEST_ENV, fakeExecutionContext } from '../test/helpers';
import { makeTestDb, type TestDb } from '../test/d1';
import type { AccountLoginsCheck } from './account-logins';
import {
  SEAT_GRANT_REFUSED_ACTION,
  assertGrantableAccount,
  type AuthzVariables,
  type GrantableAccount,
  type SendSeatLoginRefusedAlert,
} from './authz';
import { loginsCheckForTest } from './grantable-account.testing';

const VENDOR = '00000000-0000-4000-8000-000000000001';
const ADMIN = '00000000-0000-4000-8000-000000000100';
const TARGET = '00000000-0000-4000-8000-000000000200';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values({ id: VENDOR, slug: 'acme', companyName: 'Acme' });
  await t.db.insert(profiles).values([
    { id: ADMIN, role: 'admin' },
    { id: TARGET, role: 'reviewer' },
  ]);
});
afterEach(() => t.dispose());

async function run(check: AccountLoginsCheck) {
  const sendAlert = vi.fn<SendSeatLoginRefusedAlert>(async () => 'sent');
  let account: GrantableAccount | null = null;
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.post('/grant', async (c) => {
    c.set('auth', {
      userId: ADMIN,
      role: 'admin',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    account = await assertGrantableAccount(
      c,
      TARGET,
      { db: t.db, path: 'admin_provision', vendorId: VENDOR, vendorName: 'Acme' },
      { checkLogins: loginsCheckForTest(check), sendAlert },
    );
    return c.json({ ok: true });
  });
  const ctx = fakeExecutionContext();
  const res = await app.fetch(
    new Request('http://x/grant', { method: 'POST' }),
    { ...TEST_ENV, SUPPORT_EMAIL: 'support@aecintegrations.com' },
    ctx,
  );
  await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map((call) => call[0]));
  const body = (await res.json()) as { error?: { code: string; details?: unknown } };
  const audits = await t.db.select().from(auditLog);
  const profileRows = await t.db.select().from(profiles);
  return { res, body, account, sendAlert, audits, profileRows };
}

describe('assertGrantableAccount', () => {
  it('returns the target account on clean and writes nothing', async () => {
    const out = await run({ verdict: 'clean' });
    expect(out.res.status).toBe(200);
    expect(out.account).toEqual({ userId: TARGET });
    expect(out.audits).toEqual([]);
    expect(out.sendAlert).not.toHaveBeenCalled();
  });

  it('refuses unproven with 403, one audit row and the alert, and nothing else', async () => {
    const out = await run({
      verdict: 'unproven',
      reason: 'unproven_login',
      logins: [
        { identityId: 'ident-9', provider: 'azure', rules: ['created_before_confirmation'] },
      ],
    });

    expect(out.res.status).toBe(403);
    expect(out.body.error).toMatchObject({
      code: ApiErrorCode.ACCOUNT_LOGIN_UNVERIFIED,
      details: { path: 'admin_provision' },
    });
    expect(out.account).toBeNull();
    expect(out.audits).toHaveLength(1);
    const [row] = out.audits;
    expect(row).toMatchObject({
      action: SEAT_GRANT_REFUSED_ACTION,
      actorId: ADMIN,
      actorType: 'admin',
      entityType: 'vendor',
      entityId: VENDOR,
      vendorId: VENDOR,
    });
    const metadata = row!.metadata;
    expect(metadata).toEqual({
      path: 'admin_provision',
      reason: 'unproven_login',
      target_user_id: TARGET,
      identity_ids: ['ident-9'],
      rules: [
        { identity_id: 'ident-9', provider: 'azure', rules: ['created_before_confirmation'] },
      ],
    });
    // No email address anywhere in the row.
    expect(JSON.stringify(row)).not.toContain('@');
    expect(out.profileRows.find((p) => p.id === TARGET)).toMatchObject({
      role: 'reviewer',
      vendorId: null,
    });

    expect(out.sendAlert).toHaveBeenCalledTimes(1);
    const [, opts] = out.sendAlert.mock.calls[0]!;
    expect(opts).toMatchObject({
      to: 'support@aecintegrations.com',
      vendorId: VENDOR,
      vendorName: 'Acme',
      path: 'admin_provision',
      targetUserId: TARGET,
      identityCount: 1,
    });
    expect(opts.dedupeKey).toMatch(
      new RegExp(`^seat-login-refused-alert:${TARGET}:\\d{4}-\\d{2}-\\d{2}$`),
    );
  });

  it('refuses an unconfirmed account the same way', async () => {
    const out = await run({ verdict: 'unproven', reason: 'unconfirmed_account', logins: [] });
    expect(out.res.status).toBe(403);
    expect(out.audits).toHaveLength(1);
    expect(out.audits[0]!.metadata).toMatchObject({
      reason: 'unconfirmed_account',
      identity_ids: [],
    });
  });

  it('answers unavailable with 503, no audit row and no alert', async () => {
    const out = await run({ verdict: 'unavailable', reason: 'http_error' });
    expect(out.res.status).toBe(503);
    expect(out.body.error?.code).toBe(ApiErrorCode.DEPENDENCY_FAILURE);
    expect(out.audits).toEqual([]);
    expect(out.sendAlert).not.toHaveBeenCalled();
  });
});
