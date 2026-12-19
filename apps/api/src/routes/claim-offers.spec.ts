/**
 * Claim offers (AECI-2428, ADR 0062) against the in-memory D1 harness: the admin
 * create, list and cancel, the public peek and start, the claim submit with an offer
 * (approve on submit, queue, and every fallback to a normal claim), and the prune.
 */

import { CLAIM_OFFER_DAYS, CLAIM_OFFER_RETENTION_DAYS } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  billingAccounts,
  claimOffers,
  emailOptOuts,
  mailingList,
  profiles,
  vendorRequests,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { confirmationTokenHash } from '../lib/request-confirmations';
import { runClaimOfferPrune } from '../lib/claim-offers';
import type { resolveClaimantIdentity } from '../lib/claimant-identity';
import { CLEAN_LOGINS_FOR_TEST } from '../lib/grantable-account.testing';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, noSession, TEST_ENV } from '../test/helpers';
import {
  createAdminClaimOffersListHandler,
  createClaimOfferPeekHandler,
  createCreateClaimOfferHandler,
  createEmailOptOutHandler,
  createEraseClaimInvitationDataHandler,
  createUpdateClaimOfferHandler,
} from './claim-offers';
import { createClaimSubmitHandler } from './requests';
import { sendClaimSubmittedNotification } from '../lib/email';

vi.mock('../lib/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/email')>();
  return {
    ...actual,
    sendClaimSubmittedNotification: vi.fn(actual.sendClaimSubmittedNotification),
  };
});

/** The `claimOffer` the last operator alert carried. */
const alertedOffer = () =>
  vi.mocked(sendClaimSubmittedNotification).mock.calls.at(-1)?.[1].claimOffer;

const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const CLAIMANT_ID = '77777777-7777-4777-8777-777777777777';
const OWNER_ID = '88888888-8888-4888-8888-888888888888';
const EMAIL = 'pat@acme.example';

const ADMIN_AUTH: AuthzVariables['auth'] = {
  userId: ADMIN_ID,
  email: 'admin@aeci.test',
  role: 'admin',
  vendorId: null,
  entitlementTier: 'unclaimed',
  entitlement: null,
};

type Resolver = typeof resolveClaimantIdentity;

/** A claimant with no account yet: the lookup finds nothing to conflict with, and the
 *  approval provisions one. */
const resolveInvited = (): Resolver =>
  vi.fn<Resolver>(async () => ({
    outcome: 'invited',
    userId: CLAIMANT_ID,
    email: EMAIL,
    profile: null,
  }));

const resolveUnavailable = (): Resolver =>
  vi.fn<Resolver>(async () => ({ outcome: 'unavailable' }));

const resolveStaff = (): Resolver =>
  vi.fn<Resolver>(async () => ({
    outcome: 'conflict',
    reason: 'already_admin',
    userId: CLAIMANT_ID,
    email: EMAIL,
    profile: { id: CLAIMANT_ID, role: 'admin', vendorId: null, bannedAt: null, displayName: null },
  }));

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values({
    id: VENDOR_ID,
    slug: 'acme',
    companyName: 'Acme',
    website: 'https://acme.example',
  });
  await t.db.insert(profiles).values({ id: ADMIN_ID, role: 'admin' });
});
afterEach(() => t.dispose());

function env(): Env {
  return {
    ...TEST_ENV,
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    OWNERSHIP_SYNC_QUEUE: {
      send: vi.fn().mockResolvedValue(undefined),
      sendBatch: vi.fn().mockResolvedValue(undefined),
    } as unknown as Env['OWNERSHIP_SYNC_QUEUE'],
    CACHE_PURGE_QUEUE: { send: vi.fn() } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
}

function adminApp(resolve: Resolver = resolveInvited()) {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.use('*', async (c, next) => {
    c.set('auth', ADMIN_AUTH);
    await next();
  });
  app.get('/api/admin/vendors/:id/claim-offers', createAdminClaimOffersListHandler(t.factory));
  app.post(
    '/api/admin/vendors/:id/claim-offers',
    createCreateClaimOfferHandler(t.factory, resolve),
  );
  app.patch('/api/admin/claim-offers/:id', createUpdateClaimOfferHandler(t.factory));
  app.post('/api/admin/email-opt-outs', createEmailOptOutHandler(t.factory));
  app.post('/api/admin/claim-offers/erase', createEraseClaimInvitationDataHandler(t.factory));
  return app;
}

/** A session seam that reads as signed in with `email`, or nobody. */
const sessionOf = (email: string | null) => async () => email;

function publicApp(
  session: (c: unknown) => Promise<string | null> = noSession,
  resolve = resolveInvited(),
) {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(errorHandler());
  app.post('/api/claim-offers/peek', createClaimOfferPeekHandler('peek', t.factory, session));
  app.post('/api/claim-offers/start', createClaimOfferPeekHandler('start', t.factory, session));
  app.post(
    '/api/requests/claim',
    createClaimSubmitHandler(t.factory, resolve, session, {
      sendDecisionEmail: vi.fn().mockResolvedValue(undefined),
      grantCheck: CLEAN_LOGINS_FOR_TEST,
    }),
  );
  return app;
}

async function call(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: Hono<any>,
  method: string,
  path: string,
  body?: unknown,
) {
  const execCtx = fakeExecutionContext();
  const res = await app.request(
    path,
    {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env(),
    execCtx,
  );
  await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((c) => c[0]));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
}

async function createOffer(over: Record<string, unknown> = {}, resolve?: Resolver) {
  const res = await call(
    adminApp(resolve),
    'POST',
    `/api/admin/vendors/${VENDOR_ID}/claim-offers`,
    {
      email: EMAIL,
      mode: 'approve',
      label: 'A',
      basis: 'us',
      ...over,
    },
  );
  const token = res.status === 201 ? new URL(res.body.link).searchParams.get('token') : null;
  return { ...res, token };
}

const offerRow = async () => (await t.db.select().from(claimOffers))[0];

function claimBody(token: string | null, over: Record<string, unknown> = {}) {
  return {
    target_type: 'vendor',
    slug: 'acme',
    submitter_name: 'Pat Lee',
    submitter_email: EMAIL,
    submitter_title: 'CTO',
    company_legal_name: 'Acme Inc.',
    accepted_terms: true,
    routed_notice_shown: true,
    ...(token ? { offer_token: token } : {}),
    ...over,
  };
}

// ─── Admin ───────────────────────────────────────────────────────────────────

describe('admin: create, list, cancel', () => {
  it('creates an offer, returns the link once and stores only the hash', async () => {
    const res = await createOffer();
    expect(res.status).toBe(201);
    expect(res.body.link).toMatch(/^https:\/\/www\.aecintegrations\.com\/claims\/offer\?token=/);
    expect(res.body.offer).toMatchObject({
      email: EMAIL,
      mode: 'approve',
      label: 'A',
      state: 'created',
    });

    const row = await offerRow();
    expect(row.tokenHash).toBe(await confirmationTokenHash(res.token!));
    expect(row.tokenHash).not.toContain(res.token!);
    const days = (Date.parse(row.expiresAt) - Date.parse(row.createdAt)) / 86_400_000;
    expect(days).toBe(CLAIM_OFFER_DAYS);

    const audit = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'claim_offer.created'));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain(EMAIL);
  });

  it('refuses a second live offer for the same address', async () => {
    await createOffer();
    const again = await createOffer({ email: EMAIL.toUpperCase() });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CLAIM_OFFER_EXISTS');
    expect(await t.db.select().from(claimOffers)).toHaveLength(1);
  });

  it('refuses a staff address', async () => {
    const res = await createOffer({}, resolveStaff());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('GRANT_CONFLICT');
  });

  it('needs the parent tick for a vendor with a parent company', async () => {
    await t.db.update(vendors).set({ parentCompany: 'Big Group' }).where(eq(vendors.id, VENDOR_ID));
    const refused = await createOffer();
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('CLAIM_OFFER_PARENT_UNACKNOWLEDGED');
    expect((await createOffer({ parent_ack: true })).status).toBe(201);
  });

  it('lists offers with counts per label', async () => {
    await createOffer();
    await createOffer({ email: 'sam@acme.example', label: 'B' });
    const res = await call(adminApp(), 'GET', `/api/admin/vendors/${VENDOR_ID}/claim-offers`);
    expect(res.status).toBe(200);
    expect(res.body.offers).toHaveLength(2);
    expect(res.body.by_label.map((l: { label: string }) => l.label)).toEqual(['A', 'B']);
    expect(res.body).toMatchObject({ parent_company: null, has_owner: false });
  });

  it('suggests labels used on any vendor, most recently used first (AECI-2581)', async () => {
    const row = (id: string, label: string | null, createdAt: string) => ({
      id,
      vendorId: 'rec-other-vendor',
      email: `${id}@other.example`,
      tokenHash: `hash-${id}`,
      mode: 'approve',
      label,
      basis: 'us',
      createdAt,
      expiresAt: '2027-01-30T00:00:00.000Z',
    });
    await t.db
      .insert(claimOffers)
      .values([
        row('00000000-0000-4000-8000-000000000001', 'listing-request', '2026-12-01T00:00:00.000Z'),
        row('00000000-0000-4000-8000-000000000002', 'wave-1', '2026-12-10T00:00:00.000Z'),
        row('00000000-0000-4000-8000-000000000003', 'listing-request', '2026-12-12T00:00:00.000Z'),
        row('00000000-0000-4000-8000-000000000004', null, '2026-12-14T00:00:00.000Z'),
      ]);
    const res = await call(adminApp(), 'GET', `/api/admin/vendors/${VENDOR_ID}/claim-offers`);
    expect(res.status).toBe(200);
    // This vendor has no offers, so the labels come from the other vendor's.
    expect(res.body.offers).toHaveLength(0);
    expect(res.body.known_labels).toEqual(['listing-request', 'wave-1']);
  });

  it('cancels a live offer once, and the link is dead after', async () => {
    const { token } = await createOffer();
    const id = (await offerRow()).id;
    const res = await call(adminApp(), 'PATCH', `/api/admin/claim-offers/${id}`, {
      action: 'cancel',
    });
    expect(res.status).toBe(200);
    expect(res.body.offer.state).toBe('cancelled');
    const again = await call(adminApp(), 'PATCH', `/api/admin/claim-offers/${id}`, {
      action: 'cancel',
    });
    expect(again.status).toBe(422);
    const peek = await call(publicApp(), 'POST', '/api/claim-offers/peek', { token });
    expect(peek.body).toEqual({ status: 'dead', vendor: { name: 'Acme', slug: 'acme' } });
  });
});

// ─── Public ──────────────────────────────────────────────────────────────────

describe('public: peek and start', () => {
  it('an unknown token is dead with no vendor', async () => {
    const res = await call(publicApp(), 'POST', '/api/claim-offers/peek', { token: 'nope' });
    expect(res).toEqual({ status: 200, body: { status: 'dead', vendor: null } });
  });

  it('peek stamps the open once and never names the address', async () => {
    const { token } = await createOffer();
    const first = await call(publicApp(), 'POST', '/api/claim-offers/peek', { token });
    expect(first.body).toEqual({ status: 'live', vendor: { name: 'Acme', slug: 'acme' } });
    expect(JSON.stringify(first.body)).not.toContain(EMAIL);
    const opened = (await offerRow()).openedAt;
    expect(opened).not.toBeNull();
    await call(publicApp(), 'POST', '/api/claim-offers/peek', { token });
    expect((await offerRow()).openedAt).toBe(opened);
    expect((await offerRow()).startedAt).toBeNull();
  });

  it('start stamps the button press', async () => {
    const { token } = await createOffer();
    await call(publicApp(), 'POST', '/api/claim-offers/start', { token });
    expect((await offerRow()).startedAt).not.toBeNull();
  });

  it('reports a session match and stamps the sign-in only on a match', async () => {
    const { token } = await createOffer();
    const other = await call(
      publicApp(sessionOf('someone@else.example')),
      'POST',
      '/api/claim-offers/peek',
      { token },
    );
    expect(other.body.signed_in_match).toBe(false);
    expect((await offerRow()).signedInAt).toBeNull();
    const match = await call(publicApp(sessionOf(EMAIL)), 'POST', '/api/claim-offers/peek', {
      token,
    });
    expect(match.body.signed_in_match).toBe(true);
    expect((await offerRow()).signedInAt).not.toBeNull();
  });

  it('an expired offer is dead and is not stamped', async () => {
    const { token } = await createOffer();
    await t.db.update(claimOffers).set({ expiresAt: '2020-01-01T00:00:00.000Z' });
    const res = await call(publicApp(), 'POST', '/api/claim-offers/peek', { token });
    expect(res.body.status).toBe('dead');
    expect((await offerRow()).openedAt).toBeNull();
  });
});

// ─── The claim ───────────────────────────────────────────────────────────────

describe('claim submit with an offer', () => {
  it('approve: the claim is approved on submit and the offer is claimed', async () => {
    const { token } = await createOffer();
    const res = await call(
      publicApp(sessionOf(EMAIL)),
      'POST',
      '/api/requests/claim',
      claimBody(token),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ approved: true, confirmation_required: false });

    const claim = (await t.db.select().from(vendorRequests))[0];
    expect(claim).toMatchObject({ status: 'resolved', resolvedById: ADMIN_ID });
    expect(claim.claimOfferId).toBe((await offerRow()).id);
    expect(await offerRow()).toMatchObject({ claimRequestId: claim.id });
    expect((await offerRow()).claimedAt).not.toBeNull();

    const seat = (await t.db.select().from(profiles).where(eq(profiles.id, CLAIMANT_ID)))[0];
    expect(seat).toMatchObject({ role: 'vendor_admin', vendorId: VENDOR_ID });
    expect(await t.db.select().from(billingAccounts)).toHaveLength(1);

    const granted = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'vendor_claim.granted'));
    expect(granted[0]).toMatchObject({ actorId: ADMIN_ID, actorType: 'system' });
    // The operator alert waits for the approval, so it says the claim is done.
    expect(alertedOffer()).toEqual({ label: 'A', outcome: 'approved' });
  });

  it('queue: the claim goes in open and the offer is claimed', async () => {
    const { token } = await createOffer({ mode: 'queue' });
    const res = await call(
      publicApp(sessionOf(EMAIL)),
      'POST',
      '/api/requests/claim',
      claimBody(token),
    );
    expect(res.body).toMatchObject({ approved: false, confirmation_required: false });
    expect((await t.db.select().from(vendorRequests))[0].status).toBe('open');
    expect((await offerRow()).claimedAt).not.toBeNull();
    expect(alertedOffer()).toEqual({ label: 'A', outcome: 'queued' });
  });

  it('a second submit with the same offer writes nothing', async () => {
    const { token } = await createOffer({ mode: 'queue' });
    await call(publicApp(sessionOf(EMAIL)), 'POST', '/api/requests/claim', claimBody(token));
    // A used offer is no longer usable, so the second submit is a normal claim.
    const again = await call(
      publicApp(sessionOf(EMAIL)),
      'POST',
      '/api/requests/claim',
      claimBody(token),
    );
    expect(again.status).toBe(201);
    expect(again.body.approved).toBeUndefined();
    const claims = await t.db.select().from(vendorRequests);
    expect(claims.filter((c) => c.claimOfferId !== null)).toHaveLength(1);
  });

  it('a different signed-in address makes a normal claim and leaves the offer live', async () => {
    const { token } = await createOffer();
    const other = 'sam@acme.example';
    const res = await call(
      publicApp(sessionOf(other)),
      'POST',
      '/api/requests/claim',
      claimBody(token, { submitter_email: other }),
    );
    expect(res.status).toBe(201);
    expect(res.body.approved).toBeUndefined();
    expect((await t.db.select().from(vendorRequests))[0]).toMatchObject({
      status: 'open',
      claimOfferId: null,
    });
    expect((await offerRow()).claimedAt).toBeNull();
  });

  it('an anonymous submit with the token is parked, and the token is not', async () => {
    const { token } = await createOffer();
    const res = await call(publicApp(), 'POST', '/api/requests/claim', claimBody(token));
    expect(res.body.confirmation_required).toBe(true);
    const parked = await t.db.query.requestConfirmations.findFirst();
    expect(parked?.payload).not.toContain(token!);
  });

  it('a company with an owner seat is not approved on submit', async () => {
    await t.db
      .insert(profiles)
      .values({ id: OWNER_ID, role: 'vendor_admin', vendorId: VENDOR_ID, seatOwner: true });
    const { token } = await createOffer();
    const res = await call(
      publicApp(sessionOf(EMAIL)),
      'POST',
      '/api/requests/claim',
      claimBody(token),
    );
    expect(res.body.approved).toBe(false);
    const claim = (await t.db.select().from(vendorRequests))[0];
    expect(claim.status).toBe('open');
    expect(claim.routedToOwnersAt).not.toBeNull();
    expect(alertedOffer()).toEqual({ label: 'A', outcome: 'queued' });
  });

  it('a failed approval leaves an ordinary open claim', async () => {
    const { token } = await createOffer();
    const res = await call(
      publicApp(sessionOf(EMAIL), resolveUnavailable()),
      'POST',
      '/api/requests/claim',
      claimBody(token),
    );
    expect(res.status).toBe(201);
    expect(res.body.approved).toBe(false);
    expect((await t.db.select().from(vendorRequests))[0].status).toBe('open');
    expect((await offerRow()).claimedAt).not.toBeNull();
    expect(alertedOffer()).toEqual({ label: 'A', outcome: 'approval_failed' });
  });
});

// ─── Opt-outs (Chris's outreach rules 1 and 2) ───────────────────────────────

describe('admin: basis and opt-outs', () => {
  it('needs a basis, and stores it', async () => {
    expect((await createOffer({ basis: undefined })).status).toBe(400);
    const res = await createOffer({ basis: 'group_b' });
    expect(res.status).toBe(201);
    expect((await offerRow()).basis).toBe('group_b');
  });

  it('refuses an address on the opt-out list, unless they contacted us, with a note', async () => {
    await t.db.insert(emailOptOuts).values({
      id: crypto.randomUUID(),
      email: EMAIL,
      source: 'claim_offer_reply',
      note: 'Replied no',
      createdAt: new Date().toISOString(),
    });
    const refused = await createOffer();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CLAIM_OFFER_OPTED_OUT');
    expect(refused.body.error.details.sources).toEqual(['opt_out_list']);
    // A note alone is not enough: the basis must say they wrote to us.
    expect((await createOffer({ opt_out_override_note: 'Asked to claim' })).status).toBe(409);

    const allowed = await createOffer({
      basis: 'contacted',
      opt_out_override_note: 'Wrote on 2026-12-07 asking to claim',
    });
    expect(allowed.status).toBe(201);
    expect((await offerRow()).optOutOverrideNote).toBe('Wrote on 2026-12-07 asking to claim');
  });

  it('refuses a mailing list unsubscribe', async () => {
    await t.db.insert(mailingList).values({
      email: EMAIL.toUpperCase(),
      unsubscribeToken: crypto.randomUUID(),
      unsubscribedAt: new Date().toISOString(),
    });
    const res = await createOffer();
    expect(res.status).toBe(409);
    expect(res.body.error.details.sources).toEqual(['mailing_list']);
  });

  it('records a reply opt-out, cancels the live offer, and blocks the next one', async () => {
    const made = await createOffer();
    const res = await call(adminApp(), 'POST', '/api/admin/email-opt-outs', {
      email: EMAIL,
      note: 'Replied no',
      claim_offer_id: made.body.offer.id,
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ created: true, offer_cancelled: true });
    expect((await offerRow()).cancelledAt).not.toBeNull();
    const audit = await t.db.select({ action: auditLog.action }).from(auditLog);
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['email_opt_out.created', 'claim_offer.cancelled']),
    );
    expect((await createOffer()).status).toBe(409);

    const again = await call(adminApp(), 'POST', '/api/admin/email-opt-outs', {
      email: EMAIL,
      note: 'Replied no again',
    });
    expect(again.body).toEqual({ created: false, offer_cancelled: false });
  });

  it('erases every offer and the opt-out for an address, with no address in the audit row', async () => {
    await createOffer();
    await call(adminApp(), 'POST', '/api/admin/email-opt-outs', { email: EMAIL, note: 'No' });
    const res = await call(adminApp(), 'POST', '/api/admin/claim-offers/erase', { email: EMAIL });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ offers_deleted: 1, opt_out_deleted: true });
    expect(await t.db.select().from(claimOffers)).toEqual([]);
    expect(await t.db.select().from(emailOptOuts)).toEqual([]);
    const erased = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'claim_offer.erased'));
    expect(erased).toHaveLength(1);
    expect(JSON.stringify(erased[0])).not.toContain(EMAIL);
  });
});

// ─── Retention ───────────────────────────────────────────────────────────────

describe('runClaimOfferPrune', () => {
  it('deletes an unused offer past the period and keeps a claimed one', async () => {
    const old = '2024-01-01T00:00:00.000Z';
    const base = {
      vendorId: VENDOR_ID,
      mode: 'queue',
      basis: 'us',
      createdAt: old,
      expiresAt: old,
    };
    await t.db.insert(claimOffers).values([
      { ...base, id: crypto.randomUUID(), email: 'a@x.example', tokenHash: 'h1' },
      {
        ...base,
        id: crypto.randomUUID(),
        email: 'b@x.example',
        tokenHash: 'h2',
        claimedAt: old,
        claimRequestId: crypto.randomUUID(),
      },
    ]);
    const now = new Date(Date.parse(old) + (CLAIM_OFFER_RETENTION_DAYS + 1) * 86_400_000);
    const result = await runClaimOfferPrune(t.db, { now });
    expect(result.deleted).toBe(1);
    const left = await t.db.select().from(claimOffers);
    expect(left.map((o) => o.email)).toEqual(['b@x.example']);
  });
});
