/**
 * POST /api/feedback + POST /api/subscribe on the Drizzle/D1 path
 * (ADR 0016 / AECI-257), against the in-memory D1 harness. The landing
 * lead-capture forms, moved off Supabase Postgres onto D1. Inserts are awaited
 * synchronously (the landing Worker needs the `{ created }` result to shape its
 * response), so no settling context is required.
 */

import { LANDING_CF_HEADERS } from '@aeci/shared';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bookmarkMiddleware } from '../bookmark-middleware';
import { feedback, mailingList } from '../db/schema';
import type { Env } from '../env';
import { makeTestDb, recordingFactory, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  createFeedbackHandler,
  createSubscribeHandler,
  createUnsubscribeHandler,
} from './landing-forms';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => {
  t.dispose();
  vi.restoreAllMocks();
});

function postFeedback(body: unknown, extraHeaders: Record<string, string> = {}) {
  const app = buildAppWithHandler({
    method: 'post',
    path: '/api/feedback',
    handler: createFeedbackHandler(t.factory),
  });
  return app.request(
    '/api/feedback',
    {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...extraHeaders },
    },
    TEST_ENV,
    fakeExecutionContext(),
  );
}

function postSubscribe(body: unknown, extraHeaders: Record<string, string> = {}) {
  const app = buildAppWithHandler({
    method: 'post',
    path: '/api/subscribe',
    handler: createSubscribeHandler(t.factory),
  });
  return app.request(
    '/api/subscribe',
    {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...extraHeaders },
    },
    TEST_ENV,
    fakeExecutionContext(),
  );
}

function postUnsubscribe(
  body: unknown,
  opts: { query?: string; headers?: Record<string, string> } = {},
) {
  const app = buildAppWithHandler({
    method: 'post',
    path: '/api/unsubscribe',
    handler: createUnsubscribeHandler(t.factory),
  });
  const path = opts.query ? `/api/unsubscribe?${opts.query}` : '/api/unsubscribe';
  return app.request(
    path,
    {
      method: 'POST',
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
    },
    TEST_ENV,
    fakeExecutionContext(),
  );
}

/** The single mailing_list row (specs here insert at most one). */
async function onlyMailingRow() {
  const [row] = await t.db.select().from(mailingList);
  return row!;
}

describe('POST /api/feedback', () => {
  it('inserts a feedback row and returns 201 { created: true }', async () => {
    const res = await postFeedback({
      features: 'Bidirectional Revit ↔ IFC sync',
      tools: 'Revit, Navisworks',
      email: 'Aec@Example.com',
      subscribed: true,
      country: 'US',
      city: 'Denver',
      region: 'Colorado',
      timezone: 'America/Denver',
      referrer: 'https://news.ycombinator.com/',
    });
    expect(res.status).toBe(201);
    expect((await res.json()) as { created: boolean }).toEqual({ created: true });

    const rows = await t.db.select().from(feedback);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.features).toBe('Bidirectional Revit ↔ IFC sync');
    expect(rows[0]!.tools).toBe('Revit, Navisworks');
    expect(rows[0]!.email).toBe('Aec@Example.com');
    expect(rows[0]!.subscribed).toBe(true);
    expect(rows[0]!.country).toBe('US');
    expect(rows[0]!.city).toBe('Denver');
  });

  it('accepts a suggestion with no email (subscribed defaults to false)', async () => {
    const res = await postFeedback({ tools: 'AutoCAD' });
    expect(res.status).toBe(201);

    const rows = await t.db.select().from(feedback);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.email).toBeNull();
    expect(rows[0]!.subscribed).toBe(false);
  });

  it('400s when neither features nor tools is provided, and inserts nothing', async () => {
    const res = await postFeedback({ email: 'a@b.com' });
    expect(res.status).toBe(400);
    expect(await t.db.select().from(feedback)).toHaveLength(0);
  });

  it('400s a malformed body', async () => {
    const res = await postFeedback('not json');
    expect(res.status).toBe(400);
    expect(await t.db.select().from(feedback)).toHaveLength(0);
  });
});

describe('POST /api/subscribe', () => {
  it('inserts a mailing_list row and returns 201 { created: true }', async () => {
    const res = await postSubscribe({
      email: 'sub@example.com',
      country: 'US',
      utm_source: 'twitter',
      asn: 13335,
      metro_code: 751,
      as_organization: 'Cloudflare',
    });
    expect(res.status).toBe(201);
    expect((await res.json()) as { created: boolean }).toEqual({ created: true });

    const rows = await t.db.select().from(mailingList);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.email).toBe('sub@example.com');
    expect(rows[0]!.utmSource).toBe('twitter');
    expect(rows[0]!.asn).toBe(13335);
    expect(rows[0]!.metroCode).toBe(751);
    expect(rows[0]!.asOrganization).toBe('Cloudflare');
  });

  // AECI-2426: a duplicate gets the same answer as a new signup, so the response never
  // reveals whether an address is on the list.
  it('is idempotent on email: a duplicate answers exactly like a new signup and inserts no second row', async () => {
    const first = await postSubscribe({ email: 'dupe@example.com' });
    const second = await postSubscribe({ email: 'dupe@example.com' });

    expect(second.status).toBe(first.status);
    expect(second.status).toBe(201);
    expect(await second.text()).toBe(await first.text());
    expect(await t.db.select().from(mailingList)).toHaveLength(1);
  });

  it('400s an invalid email and inserts nothing', async () => {
    const res = await postSubscribe({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(await t.db.select().from(mailingList)).toHaveLength(0);
  });

  // AECI-537 — a fresh signup gets an opaque unsubscribe token and starts active.
  it('assigns an unsubscribe token on a fresh signup (unsubscribed_at null)', async () => {
    await postSubscribe({ email: 'tok@example.com' });
    const row = await onlyMailingRow();
    expect(row.unsubscribeToken).toBeTruthy();
    expect(row.unsubscribedAt).toBeNull();
  });

  // AECI-537 — soft-delete reactivation: a resubscribe after an opt-out clears
  // `unsubscribed_at`, keeps the same token, re-welcomes, and adds no second row.
  it('reactivates a previously-unsubscribed email on resubscribe (same 201 answer)', async () => {
    await postSubscribe({ email: 'back@example.com' });
    const token = (await onlyMailingRow()).unsubscribeToken!;
    await postUnsubscribe({ token });
    expect((await onlyMailingRow()).unsubscribedAt).not.toBeNull();

    const res = await postSubscribe({ email: 'back@example.com' });
    // AECI-2426: the same answer as any other signup.
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ created: true });

    const after = await onlyMailingRow();
    expect(after.unsubscribedAt).toBeNull();
    expect(after.unsubscribeToken).toBe(token);
    expect(await t.db.select().from(mailingList)).toHaveLength(1);
  });

  // AECI-250 — subscribe is the single-insert write shape: it anchors first-primary
  // + emits the bookmark (feedback/page-views deliberately don't — see handlers).
  it('threads first-primary into getDb and emits x-d1-bookmark', async () => {
    const rec = recordingFactory(t.db);
    rec.setBookmark('bk-sub');
    const env = { ...TEST_ENV } as Env;

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', bookmarkMiddleware());
    app.post('/api/subscribe', createSubscribeHandler(rec.factory));

    const res = await app.request(
      '/api/subscribe',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'ryw@example.com' }),
        headers: { 'content-type': 'application/json', 'x-d1-bookmark': 'in-7' },
      },
      env,
      fakeExecutionContext(),
    );

    expect(res.status).toBe(201);
    expect(rec.calls[0]).toEqual({ bookmark: 'in-7', constraint: 'first-primary' });
    expect(res.headers.get('x-d1-bookmark')).toBe('bk-sub');
    expect(await t.db.select().from(mailingList)).toHaveLength(1);
  });
});

// AECI-1063 (ANALYTICS.md §11b): "How did you find AEC Integrations?" on the
// mailing band, /updates and the feedback form. A later answer never overwrites one.
describe('self-reported attribution on subscribe and feedback (AECI-1063)', () => {
  const prompt = 'aec integration reviews';

  it('feedback: stores the enum and the detail on the row', async () => {
    const res = await postFeedback({
      tools: 'Revit',
      found_via: 'ai_tool',
      found_via_detail: prompt,
    });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(feedback);
    expect(row).toMatchObject({ foundVia: 'ai_tool', foundViaDetail: prompt });
  });

  it('feedback: stores NULLs when skipped, and drops a detail sent with colleague', async () => {
    await postFeedback({ tools: 'Revit' });
    await postFeedback({ tools: 'Revit', found_via: 'colleague', found_via_detail: 'Sam' });
    const rows = await t.db.select().from(feedback).orderBy(feedback.id);
    expect(rows.map((r) => [r.foundVia, r.foundViaDetail])).toEqual([
      [null, null],
      ['colleague', null],
    ]);
  });

  it('subscribe: a new row stores both columns', async () => {
    const res = await postSubscribe({
      email: 'fv@example.com',
      found_via: 'search',
      found_via_detail: prompt,
    });
    expect(res.status).toBe(201);
    expect(await onlyMailingRow()).toMatchObject({ foundVia: 'search', foundViaDetail: prompt });
  });

  it('subscribe: an active row with no answer is filled, and the response is the usual one', async () => {
    await postSubscribe({ email: 'fv@example.com' });
    const res = await postSubscribe({
      email: 'fv@example.com',
      found_via: 'event',
      found_via_detail: 'BIM World',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ created: true });
    expect(await onlyMailingRow()).toMatchObject({
      foundVia: 'event',
      foundViaDetail: 'BIM World',
    });
  });

  it('subscribe: a later answer never overwrites an earlier one, detail included', async () => {
    await postSubscribe({ email: 'fv@example.com', found_via: 'linkedin' });
    await postSubscribe({
      email: 'fv@example.com',
      found_via: 'ai_tool',
      found_via_detail: prompt,
    });
    expect(await onlyMailingRow()).toMatchObject({ foundVia: 'linkedin', foundViaDetail: null });
  });

  it('subscribe: an active email with no answer sent makes no write', async () => {
    await postSubscribe({ email: 'fv@example.com', found_via: 'search', found_via_detail: prompt });
    const update = vi.spyOn(t.db, 'update');
    const res = await postSubscribe({ email: 'fv@example.com' });
    expect(res.status).toBe(201);
    // Only the existing reactivation probe, which matches no active row. No fill.
    expect(update).toHaveBeenCalledTimes(1);
    expect(await onlyMailingRow()).toMatchObject({ foundVia: 'search', foundViaDetail: prompt });
  });

  it('subscribe: a reactivation fills an empty answer and keeps a stored one', async () => {
    await postSubscribe({ email: 'a@example.com' });
    await postSubscribe({ email: 'b@example.com', found_via: 'colleague' });
    const rows = await t.db.select().from(mailingList);
    for (const row of rows) await postUnsubscribe({ token: row.unsubscribeToken });

    await postSubscribe({ email: 'a@example.com', found_via: 'ai_tool', found_via_detail: prompt });
    await postSubscribe({ email: 'b@example.com', found_via: 'ai_tool', found_via_detail: prompt });
    const after = await t.db.select().from(mailingList).orderBy(mailingList.id);
    expect(after.map((r) => [r.email, r.unsubscribedAt, r.foundVia, r.foundViaDetail])).toEqual([
      ['a@example.com', null, 'ai_tool', prompt],
      ['b@example.com', null, 'colleague', null],
    ]);
  });

  it('subscribe: a reactivation with no answer keeps the stored one', async () => {
    await postSubscribe({
      email: 'c@example.com',
      found_via: 'other',
      found_via_detail: 'a podcast',
    });
    await postUnsubscribe({ token: (await onlyMailingRow()).unsubscribeToken });
    await postSubscribe({ email: 'c@example.com' });
    expect(await onlyMailingRow()).toMatchObject({
      unsubscribedAt: null,
      foundVia: 'other',
      foundViaDetail: 'a podcast',
    });
  });
});

// AECI-275 — the unified home's closing-CTA island POSTs through the SSR `/api/*`
// proxy, which forwards CF geo on the trusted `LANDING_CF_HEADERS` (the browser
// can't read `request.cf`). The handlers read a header when present and fall back
// to the body value otherwise, so BOTH callers work: the legacy landing Worker
// (geo in body, no headers) and the app island (geo on headers, none in body).
describe('AECI-275 trusted geo headers + app-origin', () => {
  it('subscribe: reads all geo from LANDING_CF_HEADERS when the body omits it', async () => {
    const res = await postSubscribe(
      { email: 'island@example.com', utm_source: 'home' },
      {
        [LANDING_CF_HEADERS.country]: 'GB',
        [LANDING_CF_HEADERS.city]: 'London',
        [LANDING_CF_HEADERS.region]: 'England',
        [LANDING_CF_HEADERS.timezone]: 'Europe/London',
        [LANDING_CF_HEADERS.asOrganization]: 'BT',
        [LANDING_CF_HEADERS.asn]: '2856',
        [LANDING_CF_HEADERS.metroCode]: '826',
      },
    );
    expect(res.status).toBe(201);

    const [row] = await t.db.select().from(mailingList);
    expect(row!.country).toBe('GB');
    expect(row!.city).toBe('London');
    expect(row!.region).toBe('England');
    expect(row!.timezone).toBe('Europe/London');
    expect(row!.asOrganization).toBe('BT');
    expect(row!.asn).toBe(2856);
    expect(row!.metroCode).toBe(826);
    // UTM still rides the body, untouched by the header path.
    expect(row!.utmSource).toBe('home');
  });

  it('subscribe: a trusted header wins over a body geo value (header precedence)', async () => {
    const res = await postSubscribe(
      { email: 'precedence@example.com', country: 'US', city: 'Denver' },
      { [LANDING_CF_HEADERS.country]: 'GB', [LANDING_CF_HEADERS.city]: 'London' },
    );
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(mailingList);
    expect(row!.country).toBe('GB');
    expect(row!.city).toBe('London');
  });

  it('subscribe: a malformed asn/metro header degrades to null, never NaN', async () => {
    const res = await postSubscribe(
      { email: 'nan@example.com' },
      { [LANDING_CF_HEADERS.asn]: 'not-a-number', [LANDING_CF_HEADERS.metroCode]: '' },
    );
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(mailingList);
    expect(row!.asn).toBeNull();
    expect(row!.metroCode).toBeNull();
  });

  it('feedback: reads its geo subset from headers (no asn/metro columns)', async () => {
    const res = await postFeedback(
      { tools: 'Revit' },
      {
        [LANDING_CF_HEADERS.country]: 'CA',
        [LANDING_CF_HEADERS.city]: 'Toronto',
        [LANDING_CF_HEADERS.region]: 'Ontario',
        [LANDING_CF_HEADERS.timezone]: 'America/Toronto',
      },
    );
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(feedback);
    expect(row!.country).toBe('CA');
    expect(row!.city).toBe('Toronto');
    expect(row!.region).toBe('Ontario');
    expect(row!.timezone).toBe('America/Toronto');
  });

  // The handlers have no CORS / Origin guard — they were built for the landing
  // Worker but are reached over the service binding from BOTH the landing and the
  // SSR (app) Worker. A request carrying the app origin is accepted unchanged.
  it('accepts a request carrying the app origin (no origin guard)', async () => {
    const res = await postSubscribe(
      { email: 'app-origin@example.com' },
      { origin: 'https://aec-integrations.com' },
    );
    expect(res.status).toBe(201);
    expect(await t.db.select().from(mailingList)).toHaveLength(1);
  });
});

// AECI-247/277 — retiring `apps/landing` moves its operator "new signup / new
// feedback" Resend send into these handlers (to `SUPPORT_EMAIL`, fail-open).
// AECI-327 adds a second subscribe-side send: the subscriber's welcome email. Both
// are fired fire-and-forget via `ctx.waitUntil` AFTER the DB write, so the sends
// (skipped in tests — TEST_ENV has no RESEND_API_KEY) never affect the response.
// These assert the scheduling contract: notify on a real insert (subscribe → two
// sends, feedback → one), never on the idempotent already-listed no-op.
describe('lead-capture notifications (AECI-247/277, AECI-327)', () => {
  function subscribeApp() {
    return buildAppWithHandler({
      method: 'post',
      path: '/api/subscribe',
      handler: createSubscribeHandler(t.factory),
    });
  }
  function request(
    app: Hono<{ Bindings: Env }>,
    path: string,
    body: unknown,
    ctx: ExecutionContext,
  ) {
    return app.request(
      path,
      {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      },
      TEST_ENV,
      ctx,
    );
  }

  it('subscribe: schedules both background sends (operator alert + subscriber welcome) on a fresh insert', async () => {
    const app = subscribeApp();
    const ctx = fakeExecutionContext();
    const res = await request(app, '/api/subscribe', { email: 'notify@example.com' }, ctx);
    expect(res.status).toBe(201);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(2);
  });

  it('subscribe: schedules NO send on the idempotent already-listed no-op', async () => {
    const app = subscribeApp();
    await request(app, '/api/subscribe', { email: 'dupe3@example.com' }, fakeExecutionContext());

    const ctx = fakeExecutionContext();
    const res = await request(app, '/api/subscribe', { email: 'dupe3@example.com' }, ctx);
    expect(res.status).toBe(201);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  // AECI-537 — a reactivation (resubscribe after opt-out) IS a real "signup", so
  // it re-schedules both sends, unlike the still-active no-op above.
  it('subscribe: schedules both sends again on a reactivation', async () => {
    const app = subscribeApp();
    await request(app, '/api/subscribe', { email: 'react@example.com' }, fakeExecutionContext());
    const token = (await onlyMailingRow()).unsubscribeToken!;
    await postUnsubscribe({ token });

    const ctx = fakeExecutionContext();
    const res = await request(app, '/api/subscribe', { email: 'react@example.com' }, ctx);
    expect(res.status).toBe(201);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(2);
  });

  it('feedback: schedules a background send after the insert', async () => {
    const app = buildAppWithHandler({
      method: 'post',
      path: '/api/feedback',
      handler: createFeedbackHandler(t.factory),
    });
    const ctx = fakeExecutionContext();
    const res = await request(app, '/api/feedback', { tools: 'Revit' }, ctx);
    expect(res.status).toBe(201);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });
});

// AECI-537 — token-keyed soft-delete opt-out. Serves the `/unsubscribe` page (JSON
// body) and the RFC 8058 one-click header (`?token=` query). Idempotent; a matched
// token → { ok: true }, an unknown token → { ok: false } (no membership leak).
describe('POST /api/unsubscribe (AECI-537)', () => {
  async function subscribeAndGetToken(email: string): Promise<string> {
    await postSubscribe({ email });
    const rows = await t.db.select().from(mailingList);
    return rows.find((r) => r.email === email)!.unsubscribeToken!;
  }

  it('soft-deletes the subscriber and returns 200 { ok: true }', async () => {
    const token = await subscribeAndGetToken('bye@example.com');
    const res = await postUnsubscribe({ token });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await onlyMailingRow()).unsubscribedAt).not.toBeNull();
  });

  it('returns 200 { ok: false } for an unknown token and changes nothing', async () => {
    await subscribeAndGetToken('stay@example.com');
    const res = await postUnsubscribe({ token: 'no-such-token' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false });
    expect((await onlyMailingRow()).unsubscribedAt).toBeNull();
  });

  it('is idempotent: a repeat opt-out stays ok:true and preserves the original timestamp', async () => {
    const token = await subscribeAndGetToken('again@example.com');
    await postUnsubscribe({ token });
    const firstTs = (await onlyMailingRow()).unsubscribedAt;
    expect(firstTs).not.toBeNull();

    const res = await postUnsubscribe({ token });
    expect(await res.json()).toEqual({ ok: true });
    // COALESCE(unsubscribed_at, now) keeps the first opt-out time.
    expect((await onlyMailingRow()).unsubscribedAt).toBe(firstTs);
  });

  it('accepts the token from the ?token= query (one-click) and ignores the form body', async () => {
    const token = await subscribeAndGetToken('oneclick@example.com');
    const res = await postUnsubscribe('List-Unsubscribe=One-Click', {
      query: `token=${encodeURIComponent(token)}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await onlyMailingRow()).unsubscribedAt).not.toBeNull();
  });

  it('400s when no token is provided', async () => {
    const res = await postUnsubscribe({});
    expect(res.status).toBe(400);
  });
});
