/**
 * `POST /api/requests/listing` (AECI-1293, `VENDOR_PROGRAM_PAGE_SPEC.md` §15.4) against
 * the in-memory D1 harness: the row and its audit row in ONE batch, no vendor terms
 * acceptance (AECI-1705), validation, the operator alert after commit, and the Rule A
 * placement of the path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  agreementAcceptances,
  auditLog,
  listingRequests,
  vendorRequests,
  workflowInstances,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  buildAppWithHandler,
  fakeExecutionContext,
  signedInAsTyped,
  TEST_ENV,
} from '../test/helpers';
import { createListingRequestHandler, LISTING_REQUEST_RECEIVED } from './listing-requests';
import { runBatch } from '../db/batch';

// AECI-2627: `runBatch` wrapped in a pass-through spy, so a test can count the
// batches a request runs and the statements each one holds, as it did on `db.batch`.
vi.mock('../db/batch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/batch')>();
  return { ...actual, runBatch: vi.fn(actual.runBatch) };
});
const batchSpy = vi.mocked(runBatch);
beforeEach(() => {
  batchSpy.mockReset();
});

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => {
  t.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PATH = '/api/requests/listing';
const app = () =>
  buildAppWithHandler({
    method: 'post',
    path: PATH,
    handler: createListingRequestHandler(t.factory, signedInAsTyped),
  });

const validBody = {
  listing_name: 'Site Diary Pro',
  website: 'https://sitediary.example.com',
  submitter_name: 'Pat Lee',
  submitter_email: 'pat@sitediary.example.com',
  submitter_title: 'VP Partnerships',
  company_legal_name: 'Acme, Inc.',
  // AECI-1705: required, and no vendor terms box.
  company_country: 'GB',
  body: 'We make two products.',
};

function post(
  body: unknown,
  env = TEST_ENV,
  execCtx = fakeExecutionContext(),
  headers: Record<string, string> = {},
) {
  return app().request(
    PATH,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    env,
    execCtx,
  );
}

describe('POST /api/requests/listing', () => {
  it('writes the row and its audit row, and answers 201 with the request id', async () => {
    const res = await post(validBody);
    expect(res.status).toBe(201);
    const json = (await res.json()) as { request_id: string; message: string };
    expect(json.message).toBe(LISTING_REQUEST_RECEIVED);

    const rows = await t.db.select().from(listingRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: json.request_id,
      listingName: 'Site Diary Pro',
      website: 'https://sitediary.example.com',
      submitterEmail: 'pat@sitediary.example.com',
      submitterName: 'Pat Lee',
      submitterRole: null,
      submitterLinkedinUrl: null,
      companyLegalName: 'Acme, Inc.',
      companyCountry: 'GB',
      body: 'We make two products.',
      foundVia: null,
      foundViaDetail: null,
      status: 'open',
    });

    // The request's audit row only: no vendor terms acceptance (AECI-1705).
    const audits = await t.db.select().from(auditLog);
    expect(audits.map((a) => a.action)).toEqual(['listing_request.created']);
    const created = audits[0]!;
    expect(created).toMatchObject({
      action: 'listing_request.created',
      entityType: 'listing_request',
      entityId: json.request_id,
      actorType: 'user',
    });
    // Never the typed name, website or email in the audit metadata.
    // AECI-1435: `confirmation` says how the address was shown to be theirs.
    expect(created.metadata).toEqual({
      source: 'claim-dialog',
      has_linkedin: false,
      found_via: null,
      confirmation: 'session',
    });

    // Its own table: nothing in vendor_requests, and no workflow rows.
    expect(await t.db.select().from(vendorRequests)).toHaveLength(0);
    expect(await t.db.select().from(workflowInstances)).toHaveLength(0);
  });

  it('commits the insert and its audit row in ONE db.batch (ADR 0022)', async () => {
    batchSpy.mockClear();
    const batch = batchSpy;
    await post(validBody);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]![1]).toHaveLength(2);
  });

  // ── AECI-1705: a request to be listed, not a claim ─────────────────────────
  it.each([
    ['omitted', undefined],
    ['true, from a stale bundle', true],
    ['false', false],
  ])('accepts accepted_terms %s and writes no acceptance', async (_label, value) => {
    const res = await post(
      { ...validBody, accepted_terms: value },
      TEST_ENV,
      fakeExecutionContext(),
      {
        'cf-connecting-ip': '203.0.113.9',
        'user-agent': 'Mozilla/5.0 (test)',
      },
    );
    expect(res.status).toBe(201);
    expect(await t.db.select().from(listingRequests)).toHaveLength(1);
    expect(await t.db.select().from(agreementAcceptances)).toHaveLength(0);
    const audits = await t.db.select().from(auditLog);
    expect(audits.map((a) => a.action)).not.toContain('agreement.accepted');
  });

  it.each([
    ['missing', undefined],
    ['blank', ''],
    ['free text', 'United Kingdom'],
    ['not an assigned code', 'ZZ'],
  ])(
    'rejects company_country %s with VALIDATION_FAILED on the field and writes nothing',
    async (_label, value) => {
      const res = await post({ ...validBody, company_country: value });
      expect(res.status).toBe(400);
      const { error } = (await res.json()) as { error: { code: string; field?: string } };
      expect(error).toMatchObject({ code: 'VALIDATION_FAILED', field: 'company_country' });
      expect(await t.db.select().from(listingRequests)).toHaveLength(0);
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
    },
  );

  it('stores the country code upper-cased', async () => {
    expect((await post({ ...validBody, company_country: 'de' })).status).toBe(201);
    const [row] = await t.db.select().from(listingRequests);
    expect(row!.companyCountry).toBe('DE');
  });

  it('writes neither the request nor its audit row when the batch fails', async () => {
    batchSpy.mockRejectedValueOnce(new Error('D1 down'));
    const res = await post(validBody);
    expect(res.status).toBe(500);
    expect(await t.db.select().from(listingRequests)).toHaveLength(0);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('sends the claimant a claim-received receipt after the alert, on production', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response('{"id":"re_1"}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const env = {
      ...TEST_ENV,
      ENV: 'production' as const,
      RESEND_API_KEY: 'rk_test',
      EMAIL_FROM: 'AEC Integrations <notifications@aecintegrations.com>',
      SUPPORT_EMAIL: 'support@aecintegrations.com',
      PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    };
    const execCtx = fakeExecutionContext();
    expect((await post(validBody, env, execCtx)).status).toBe(201);
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((call) => call[0]));

    const resend = fetchMock.mock.calls
      .filter(([url]) => String(url).includes('resend'))
      .map(
        ([, init]) =>
          JSON.parse(String(init!.body)) as { to: string; subject: string; text: string },
      );
    expect(resend.map((m) => String(m.to))).toEqual([
      'support@aecintegrations.com',
      'pat@sitediary.example.com',
    ]);
    const receipt = resend[1]!;
    expect(receipt.subject).toBe('We received your listing request');
    expect(receipt.subject).not.toContain('Site Diary Pro');
    expect(receipt.text).toContain('Site Diary Pro');
    // AECI-1705: a listing request accepted no terms, so the receipt names none.
    expect(receipt.text).not.toContain('/legal/vendor-terms');
    expect(receipt.text).not.toContain('Vendor terms you accepted');
    expect(receipt.text).toContain('How claiming works after we add it');
    expect(receipt.text).toContain('Nothing happens unless we add the listing.');
    expect(receipt.text).not.toContain('/vendor?');
    expect(receipt.text).not.toContain('/auth/');
  });

  it('stores "" optional answers as NULL and an omitted body as ""', async () => {
    const { body: _b, ...minimal } = validBody;
    const res = await post({ ...minimal, submitter_linkedin_url: '' });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(listingRequests);
    expect(row).toMatchObject({ submitterLinkedinUrl: null, body: '' });
  });

  // ── AECI-1063: "How did you find AEC Integrations?" (ANALYTICS.md §11b) ──────
  it('stores the answer and its detail, and audits the enum but never the detail', async () => {
    const prompt = 'which tools connect Procore to Revit';
    const res = await post({ ...validBody, found_via: 'ai_tool', found_via_detail: ` ${prompt} ` });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(listingRequests);
    expect(row).toMatchObject({ foundVia: 'ai_tool', foundViaDetail: prompt });
    const audits = await t.db.select().from(auditLog);
    const created = audits.find((a) => a.action === 'listing_request.created')!;
    expect(created.metadata).toMatchObject({ found_via: 'ai_tool' });
    expect(created.metadata).not.toHaveProperty('found_via_detail');
    for (const audit of audits) expect(JSON.stringify(audit)).not.toContain(prompt);
  });

  it('drops a detail sent with a choice that has no follow-up', async () => {
    const res = await post({ ...validBody, found_via: 'colleague', found_via_detail: 'Sam' });
    expect(res.status).toBe(201);
    const [row] = await t.db.select().from(listingRequests);
    expect(row).toMatchObject({ foundVia: 'colleague', foundViaDetail: null });
  });

  it('rejects an unknown channel with VALIDATION_FAILED', async () => {
    const res = await post({ ...validBody, found_via: 'tiktok' });
    expect(res.status).toBe(400);
    expect(await t.db.select().from(listingRequests)).toHaveLength(0);
  });

  // AECI-1365: the plan question is retired. An old client may still send the key.
  it.each(['managed', 'gold'])(
    'returns 201 for a retired plan_interest %j and audits nothing for it',
    async (value) => {
      const res = await post({ ...validBody, plan_interest: value });
      expect(res.status).toBe(201);
      const [audit] = await t.db.select().from(auditLog);
      expect(audit!.metadata).not.toHaveProperty('plan_interest');
    },
  );

  it.each([
    ['a missing name', { listing_name: '' }],
    ['an http website', { website: 'http://sitediary.example.com' }],
    ['a website that is not a URL', { website: 'sitediary' }],
    ['a non-LinkedIn profile', { submitter_linkedin_url: 'https://example.com/in/pat' }],
    ['a missing title', { submitter_title: '' }],
    ['comments over 2000 characters', { body: 'x'.repeat(2001) }],
  ])('rejects %s with VALIDATION_FAILED and writes nothing', async (_label, patch) => {
    const res = await post({ ...validBody, ...patch });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'VALIDATION_FAILED',
    );
    expect(await t.db.select().from(listingRequests)).toHaveLength(0);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('answers MALFORMED_REQUEST to a body that is not JSON', async () => {
    const res = await app().request(
      PATH,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' },
      TEST_ENV,
      fakeExecutionContext(),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'MALFORMED_REQUEST',
    );
  });

  it('emails SUPPORT_EMAIL after commit, reply-to the submitter, with no plan row', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response('{"id":"re_1"}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const env = {
      ...TEST_ENV,
      RESEND_API_KEY: 'rk_test',
      EMAIL_FROM: 'AEC Integrations <notifications@aecintegrations.com>',
      SUPPORT_EMAIL: 'support@aecintegrations.com',
    };
    const execCtx = fakeExecutionContext();
    const res = await post(
      { ...validBody, found_via: 'ai_tool', found_via_detail: 'aec takeoff tools' },
      env,
      execCtx,
    );
    expect(res.status).toBe(201);
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((call) => call[0]));

    const resend = fetchMock.mock.calls.filter(([url]) => String(url).includes('resend'));
    expect(resend).toHaveLength(1);
    const sent = JSON.parse(String(resend[0]![1]!.body)) as {
      to: string | string[];
      subject: string;
      text: string;
      reply_to?: string | string[];
    };
    expect(String(sent.to)).toContain('support@aecintegrations.com');
    expect(sent.subject).toContain('[AECi] Listing request: Site Diary Pro');
    expect(String(sent.reply_to)).toContain('pat@sitediary.example.com');
    expect(sent.text).not.toContain('Plan interest');
    expect(sent.text).toContain('https://sitediary.example.com');
    // AECI-1705: every field the form collects, and no queue to open.
    for (const line of [
      'Company legal name',
      'Acme, Inc.',
      'Company country',
      'United Kingdom (GB)',
      'Found us via',
      'ChatGPT, Claude, Perplexity or another AI tool: aec takeoff tools',
      'VP Partnerships',
      'We make two products.',
      'Add the listing, then reply to this email.',
    ]) {
      expect(sent.text).toContain(line);
    }
    expect(sent.text).not.toContain('Open the requests queue');
    expect(sent.text).not.toContain('/admin/requests');
  });

  it('still answers 201 when the alert send fails (fail-open)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    );
    const env = {
      ...TEST_ENV,
      RESEND_API_KEY: 'rk_test',
      EMAIL_FROM: 'AEC Integrations <notifications@aecintegrations.com>',
      SUPPORT_EMAIL: 'support@aecintegrations.com',
    };
    const execCtx = fakeExecutionContext();
    const res = await post(validBody, env, execCtx);
    expect(res.status).toBe(201);
    await Promise.all(vi.mocked(execCtx.waitUntil).mock.calls.map((call) => call[0]));
    expect(await t.db.select().from(listingRequests)).toHaveLength(1);
  });

  it('sits under /api/requests/, the prefix zone Rule A caps per IP (waf-rate-limits.md §1)', () => {
    expect(PATH.startsWith('/api/requests/')).toBe(true);
  });
});
