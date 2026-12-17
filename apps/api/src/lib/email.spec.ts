/**
 * Unit coverage for the email transport (`lib/email.ts`).
 *
 * Two layers, two suites:
 *   - Transactional templates (AECI-240): every send NEVER throws and resolves to
 *     an `EmailOutcome`. Absent `RESEND_API_KEY`/`EMAIL_FROM` or empty recipient →
 *     silent `'skipped'` (no fetch); 2xx → `'sent'`; non-2xx → `'failed'`; a
 *     network error or timeout → `'unknown'` (logged, never thrown). Each template helper POSTs the right
 *     `to`/subject/body. Global `fetch` is stubbed; `POSTHOG_PROJECT_KEY` is unset so the
 *     `warn`/metric paths are no-ops. Mirrors `toxicity.spec.ts`.
 *   - Low-level transport (AECI-241): `sendEmail` + `parseRecipients` with a faked
 *     `fetch` — skip/sent/failed outcomes and the never-throw guarantee.
 */

import type { Context } from 'hono';
import type { TerminationStatement } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { submitCount } from '../posthog';
import { EMAIL_LOGO_URL, OPERATOR_POSTAL_ADDRESS } from './email-layout';
import type { Env } from '../env';
import {
  claimReceivedDedupeKey,
  claimRoutedAlertLine,
  sendClaimReceivedEmail,
  parseRecipients,
  resendIdempotencyKey,
  recordEmailSend,
  sendAccountDeletionEmail,
  CONNECTOR_VENDOR_FLAG,
  DIGEST_LIST_LIMIT,
  sendAttestationDigestEmail,
  sendAttestationOpsDigestEmail,
  type AttestationDigestFinding,
  sendClaimApprovedEmail,
  claimAutoRejectedAlertLine,
  sendClaimDecisionEmail,
  sendClaimRejectedEmail,
  sendClaimSubmittedNotification,
  sendContestSubmittedNotification,
  sendContestDeclinedProtestWindowEmail,
  sendContestProtestOpenedEmail,
  sendContestProtestReplyReminderEmail,
  sendClaimOwnerFallbackAlert,
  sendClaimOwnerReviewEmail,
  sendClaimOwnerReviewReminderEmail,
  sendLicenseUnassignedReminderEmail,
  sendVendorClaimNudgeEmail,
  sendProtestSubmittedAlert,
  formatDeadline,
  sendEmail,
  sendEntitlementExpiringAdminEmail,
  sendEntitlementExpiringEmail,
  sendRenewalCancelledEmail,
  sendLegalTermsChangeEmail,
  sendLegalFirstEffectiveEmail,
  type LegalFirstEffectiveSubject,
  bytesToBase64,
  legalNoticeAttachmentName,
  type LegalTermsChangeSubject,
  sendLandingFeedbackNotification,
  sendLandingSignupNotification,
  sendMailingListWelcomeEmail,
  sendReviewApprovedEmail,
  sendReviewRejectedEmail,
  sendReviewUpdateRejectedEmail,
  sendReviewRemovedEmail,
  sendReviewUpdateRemovedEmail,
  sendProductRequestDecidedEmail,
  sendCorrectionReplyEmail,
  sendLicenseReleaseRequestAlert,
  sendLicensesGrantedEmail,
  sendPaymentFailedEmail,
  sendManagedEndedEmail,
  sendVendorSuspendedEmail,
  sendVendorSuspensionLiftedEmail,
  sendVendorTerminatedEmail,
  vendorProductIntegrationsUrl,
  sendReviewSubmittedAlert,
  sendReviewSubmittedEmail,
  type SubmittedReviewSummary,
  sendStaleClaimTicketAlert,
  sendCronJobFailedAlert,
  sendStripeReconcileAlert,
  sendStuckRequestAdminAlert,
  sendSeatInvite,
  sendTransactionalEmail,
  sendVendorReviewPublishedEmail,
  sendVendorSeatInviteEmail,
  type EmailContext,
} from './email';

// The `aeci.email.send` count + the `warn` log ride the shared transport; mock it
// so we can assert per-branch outcome tags without a real Datadog intake.
vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

const RESEND_URL = 'https://api.resend.com/emails';

/** The tag arrays recorded for `aeci.email.send` this test. */
function sendTags(): string[][] {
  return vi
    .mocked(submitCount)
    .mock.calls.filter((call) => call[3] === 'aeci.email.send')
    .map((call) => call[5] as string[]);
}

/** Parse the JSON body of the last `fetch` call. */
function lastBody(fetchSpy: MockInstance): Record<string, unknown> {
  const call = fetchSpy.mock.calls.at(-1);
  return JSON.parse(String((call?.[1] as RequestInit | undefined)?.body)) as Record<
    string,
    unknown
  >;
}

/** Minimal context the client reads: env (key/sender/site) + the telemetry triple.
 *  `RESEND_API_KEY` + `EMAIL_FROM` are set by default so sends go out. `ENV` defaults
 *  to `production` so outside test addresses pass the AECI-1198 tier policy; the
 *  policy suite overrides it. */
function fakeContext(env: Partial<Env> = {}): EmailContext {
  return {
    env: {
      ENV: 'production',
      POSTHOG_PROJECT_KEY: undefined,
      RESEND_API_KEY: 'rk_test',
      EMAIL_FROM: 'AEC Integrations <notifications@aecintegrations.com>',
      ...env,
    } as Env,
    executionCtx: { waitUntil: () => {}, passThroughOnException: () => {} },
    req: { raw: new Request('https://api.test/x', { method: 'POST' }) },
  } as unknown as Context<{ Bindings: Env }>;
}

const ok = () => new Response('{"id":"re_1"}', { status: 200 });

beforeEach(() => {
  vi.mocked(submitCount).mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe('sendTransactionalEmail (low-level)', () => {
  it('POSTs to Resend with Bearer auth + from/to/subject/text on a 2xx → sent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      html: '<p>Body</p>',
      template: 'review-submitted',
    });

    expect(outcome).toBe('sent');
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe(RESEND_URL);
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer rk_test');
    expect(lastBody(fetchSpy)).toMatchObject({
      from: 'AEC Integrations <notifications@aecintegrations.com>',
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      html: '<p>Body</p>',
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(sendTags()).toEqual([['outcome:sent', 'template:review-submitted']]);
  });

  it('blind-copies EMAIL_BCC on every send', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext({ EMAIL_BCC: 'support@aecintegrations.com' }), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'review-submitted',
    });
    expect(lastBody(fetchSpy)).toMatchObject({
      to: 'r@example.com',
      bcc: ['support@aecintegrations.com'],
    });
  });

  it('omits bcc when EMAIL_BCC is unset or is already the recipient', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'review-submitted',
    });
    expect(lastBody(fetchSpy)).not.toHaveProperty('bcc');

    await sendTransactionalEmail(fakeContext({ EMAIL_BCC: 'Support@AECIntegrations.com' }), {
      to: 'support@aecintegrations.com',
      subject: 'Hi',
      text: 'Body',
      template: 'claim-submitted-alert',
    });
    expect(lastBody(fetchSpy)).not.toHaveProperty('bcc');
  });

  it('skips silently (no fetch) when RESEND_API_KEY is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const outcome = await sendTransactionalEmail(fakeContext({ RESEND_API_KEY: undefined }), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'review-submitted',
    });

    expect(outcome).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sendTags()).toEqual([['outcome:skipped', 'template:review-submitted']]);
  });

  it('skips when EMAIL_FROM is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const outcome = await sendTransactionalEmail(fakeContext({ EMAIL_FROM: undefined }), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'review-approved',
    });
    expect(outcome).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('skips when the recipient is empty (an unresolved address)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const outcome = await sendTransactionalEmail(fakeContext(), {
      to: '',
      subject: 'Hi',
      text: 'Body',
      template: 'review-approved',
    });
    expect(outcome).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns failed (never throws) on a non-2xx response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 422 }));
    const outcome = await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'account-deleted',
    });
    expect(outcome).toBe('failed');
    expect(sendTags()).toEqual([['outcome:failed', 'template:account-deleted']]);
  });

  it('returns unknown (never throws) on a network error: the mail may be out (AECI-1197 review)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network down'));
    await expect(
      sendTransactionalEmail(fakeContext(), {
        to: 'r@example.com',
        subject: 'Hi',
        text: 'Body',
        template: 'account-deleted',
      }),
    ).resolves.toBe('unknown');
    expect(sendTags()).toEqual([['outcome:unknown', 'template:account-deleted']]);
  });

  it('returns unknown on a timeout (AbortError), not failed (AECI-1197 review)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    );
    await expect(
      sendTransactionalEmail(fakeContext(), {
        to: 'r@example.com',
        subject: 'Hi',
        text: 'Body',
        template: 'account-deleted',
      }),
    ).resolves.toBe('unknown');
  });

  it('sends a tier-scoped Idempotency-Key with a body hash on a keyed send, and none unkeyed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'account-deleted',
      dedupeKey: 'review-decision:rev-1',
    });
    await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'account-deleted',
    });
    const headers = fetchSpy.mock.calls.map(
      (call) => (call[1] as RequestInit).headers as Record<string, string>,
    );
    expect(headers[0]!['Idempotency-Key']).toMatch(
      /^production:review-decision:rev-1:[0-9a-f]{16}$/,
    );
    expect(headers[1]).not.toHaveProperty('Idempotency-Key');
  });
});

describe('resendIdempotencyKey', () => {
  it('prefixes the tier, because every tier shares one Resend account', async () => {
    expect(await resendIdempotencyKey({ ENV: 'staging' }, 'k:1', 'b')).toMatch(
      /^staging:k:1:[0-9a-f]{16}$/,
    );
    expect(await resendIdempotencyKey({}, 'k:1', 'b')).toMatch(/^non-production:k:1:[0-9a-f]{16}$/);
  });

  it('keeps the key for the same body and changes it for a new body', async () => {
    const env = { ENV: 'production' };
    expect(await resendIdempotencyKey(env, 'k', 'one')).toBe(
      await resendIdempotencyKey(env, 'k', 'one'),
    );
    expect(await resendIdempotencyKey(env, 'k', 'one')).not.toBe(
      await resendIdempotencyKey(env, 'k', 'two'),
    );
  });

  it('hashes a key over 256 characters or outside printable ASCII to SHA-256 hex', async () => {
    const long = await resendIdempotencyKey({ ENV: 'production' }, 'x'.repeat(300), 'b');
    expect(long).toMatch(/^[0-9a-f]{64}$/);
    expect(await resendIdempotencyKey({ ENV: 'production' }, 'café', 'b')).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(await resendIdempotencyKey({ ENV: 'production' }, 'a b', 'b')).toMatch(/^[0-9a-f]{64}$/);
  });
});

const REVIEW: SubmittedReviewSummary = {
  reviewId: 'rev-1',
  productName: 'Procore',
  productSlug: 'procore',
  ratingOverall: 4,
  ratingOnboarding: 3,
  title: 'Solid field tool',
  body: 'x'.repeat(500),
  roleAtCompany: 'IT',
  reviewerFirm: 'CADs are us',
  yearsUsing: 3,
  wouldRecommend: null,
};

describe('sendReviewSubmittedEmail', () => {
  it('names the product and repeats what the reviewer submitted', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendReviewSubmittedEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      { to: 'rev@example.com', review: REVIEW },
    );

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('rev@example.com');
    expect(body.subject).toBe('Your review of Procore is in moderation');
    const text = String(body.text);
    expect(text).toContain('Overall rating: 4 of 5');
    expect(text).toContain('Onboarding rating: 3 of 5');
    expect(text).toContain('Headline: Solid field tool');
    expect(text).toContain('Role: IT');
    expect(text).toContain('Firm: CADs are us');
    expect(text).toContain('Years using: 3');
    // Unanswered optional fields are left out, not shown as blanks.
    expect(text).not.toContain('Would recommend');
    // The body is an excerpt in the reviewer's copy.
    expect(text).not.toContain('x'.repeat(500));
    expect(text).toContain('View Procore: https://aecintegrations.com/products/procore');
    // House layout, no em dash in the subject.
    expect(String(body.html)).toContain('AEC Integrations</td>');
    expect(String(body.subject)).not.toContain('—');
  });

  it('escapes reviewer-supplied text in the HTML part', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewSubmittedEmail(fakeContext(), {
      to: 'rev@example.com',
      review: { ...REVIEW, title: '<script>x</script>' },
    });
    expect(String(lastBody(fetchSpy).html)).not.toContain('<script>');
  });

  it('skips when the reviewer email is undefined', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await sendReviewSubmittedEmail(fakeContext(), { to: undefined, review: REVIEW })).toBe(
      'skipped',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('sendReviewSubmittedAlert', () => {
  it('sends the whole review to SUPPORT_EMAIL with a moderation-queue CTA', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendReviewSubmittedAlert(
      fakeContext({
        SUPPORT_EMAIL: 'support@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://staging.aecintegrations.com',
      }),
      { review: REVIEW, reviewerEmail: 'rev@example.com', toxicityScore: 0.02 },
    );

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('support@aecintegrations.com');
    expect(body.subject).toBe('[AECi] New review to moderate: Procore');
    const text = String(body.text);
    expect(text).toContain('Reviewer: rev@example.com');
    expect(text).toContain('x'.repeat(500));
    expect(text).toContain('Toxicity score: 0.02');
    expect(text).toContain('Environment: staging.aecintegrations.com');
    expect(text).toContain(
      'Open the moderation queue: https://staging.aecintegrations.com/admin/reviews',
    );
    expect(sendTags()).toEqual([['outcome:sent', 'template:review-submitted-alert']]);
  });

  it('reports an unscored review rather than a blank', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewSubmittedAlert(fakeContext({ SUPPORT_EMAIL: 'ops@example.com' }), {
      review: REVIEW,
      reviewerEmail: undefined,
      toxicityScore: null,
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Toxicity score: not scored');
    expect(text).toContain('Reviewer: unknown');
  });

  it('skips when SUPPORT_EMAIL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(
      await sendReviewSubmittedAlert(fakeContext(), {
        review: REVIEW,
        reviewerEmail: 'rev@example.com',
        toxicityScore: null,
      }),
    ).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('sendReviewApprovedEmail', () => {
  it('subjects on the product name and links to the product when PUBLIC_SITE_URL is set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewApprovedEmail(fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }), {
      to: 'rev@example.com',
      productName: 'Procore',
      productSlug: 'procore',
    });

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your review of Procore is now live');
    expect(String(body.text)).toContain('https://aecintegrations.com/products/procore');
    expect(String(body.html)).toContain('https://aecintegrations.com/products/procore');
  });

  it('omits the link (no dead host) when PUBLIC_SITE_URL is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewApprovedEmail(fakeContext(), {
      to: 'rev@example.com',
      productName: 'Procore',
      productSlug: 'procore',
    });
    expect(String(lastBody(fetchSpy).text)).not.toContain('/products/');
  });
});

describe('sendVendorReviewPublishedEmail (AECI-1180)', () => {
  const REVIEW = {
    to: 'seat@autodesk.test',
    vendorSlug: 'autodesk',
    reviewId: 'rev-1',
    dedupeKey: 'vendor-review-published:rev-1:p-1',
    productName: 'Revit',
    productSlug: 'revit',
    title: 'Solid <for> coordination',
    ratingOverall: 4,
    ratingOnboarding: 3,
  };

  it('names the product, quotes the headline and ratings, and links to the portal Reviews tab', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendVendorReviewPublishedEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com/' }),
      REVIEW,
    );
    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('seat@autodesk.test');
    expect(body.subject).toBe('New review of Revit on AEC Integrations');
    const text = String(body.text);
    expect(text).toContain('“Solid <for> coordination”');
    expect(text).toContain('4 of 5');
    expect(text).toContain('3 of 5');
    expect(text).toContain('https://aecintegrations.com/vendor/autodesk/products/revit/reviews');
    // The headline is reviewer text: escaped in the HTML part.
    expect(String(body.html)).toContain('Solid &lt;for&gt; coordination');
    expect(String(body.html)).not.toContain('<for>');
    expect(sendTags()).toEqual([['outcome:sent', 'template:vendor-review-published']]);
    // AECI-1202: the per-seat key rides to Resend, so a replay cannot send twice.
    const headers = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toMatch(
      /^production:vendor-review-published:rev-1:p-1:[0-9a-f]{16}$/,
    );
  });

  it('omits the CTA when PUBLIC_SITE_URL is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorReviewPublishedEmail(fakeContext(), REVIEW);
    expect(String(lastBody(fetchSpy).text)).not.toContain('/vendor/');
  });
});

describe('sendReviewRejectedEmail', () => {
  it('includes the moderator reason and a not-published subject', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewRejectedEmail(fakeContext(), {
      to: 'rev@example.com',
      productName: 'Bluebeam',
      reason: 'Please remove the profanity.',
    });

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your review of Bluebeam was not published');
    expect(String(body.text)).toContain('Please remove the profanity.');
  });

  // AECI-1257: a rejected review is still the one review, so no resubmit invite.
  it('says the review stays as the one review and never invites a resubmission', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewRejectedEmail(fakeContext(), {
      to: 'rev@example.com',
      productName: 'A & B',
      reason: 'Too short.',
    });

    const body = lastBody(fetchSpy);
    const text = String(body.text);
    const html = String(body.html);
    expect(text).toContain('this stays as your review of A & B');
    expect(html).toContain('this stays as your review of <strong>A &amp; B</strong>');
    expect(text).not.toMatch(/submit an updated review|needs revision/i);
  });
});

// AECI-1949: a ban-reject must not point a banned person at a page they cannot open.
describe('sendReviewUpdateRejectedEmail', () => {
  it('invites a new update from the account page on a normal reject', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewUpdateRejectedEmail(fakeContext(), {
      to: 'rev@example.com',
      productName: 'Revit',
      reason: 'Offers an incentive.',
    });

    const body = lastBody(fetchSpy);
    expect(String(body.text)).toContain('Offers an incentive.');
    expect(String(body.text)).toContain('You can add a new update from your account page.');
  });

  it('drops the account-page line when the update was rejected by a ban', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewUpdateRejectedEmail(fakeContext(), {
      to: 'rev@example.com',
      productName: 'Revit',
      reason: 'Declined.',
      afterBan: true,
    });

    const body = lastBody(fetchSpy);
    for (const part of [String(body.text), String(body.html)]) {
      expect(part).toContain('Your original review is still published, unchanged.');
      expect(part).not.toMatch(/account page|add a new update/i);
    }
  });
});

// AECI-2331: the removal emails. They name the review, say it was removed, give the
// reason, and promise no appeal. The reply line rides on a reply-to address.
describe('sendReviewRemovedEmail', () => {
  const SUPPORT = { SUPPORT_EMAIL: 'support@aecintegrations.com' };

  it('names the review, says it was removed, gives the reason, and lets the reviewer reply', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendReviewRemovedEmail(fakeContext(SUPPORT), {
      to: 'rev@example.com',
      productName: 'A & B',
      reviewTitle: 'Sync <drops> parameters',
      reason: 'It names an employee.',
      dedupeKey: 'review-removed:r1',
      entity: { type: 'review', id: 'r1' },
    });
    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.subject).toContain('Your review of A & B was removed');
    expect(body.reply_to).toBe('support@aecintegrations.com');
    const text = String(body.text);
    const html = String(body.html);
    expect(text).toContain(
      'We removed your review of A & B, "Sync <drops> parameters", from AEC Integrations.',
    );
    expect(text).toContain('Moderator note: It names an employee.');
    expect(text).toContain('If you have a question, reply to this email.');
    expect(html).toContain('<strong>A &amp; B</strong>, "Sync &lt;drops&gt; parameters"');
    for (const part of [text, html]) {
      expect(part).not.toMatch(/appeal|rectify|reinstate|restore/i);
    }
  });

  it('has no reply line when there is no reply-to address', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewRemovedEmail(fakeContext({ SUPPORT_EMAIL: undefined }), {
      to: 'rev@example.com',
      productName: 'Revit',
      reviewTitle: 'T',
      reason: 'Breach.',
    });
    const body = lastBody(fetchSpy);
    expect(body.reply_to).toBeUndefined();
    expect(String(body.text)).not.toContain('reply to this email');
  });

  it('skips with no fetch when the reviewer has no address', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendReviewRemovedEmail(fakeContext(), {
      to: undefined,
      productName: 'Revit',
      reviewTitle: 'T',
      reason: 'Breach.',
    });
    expect(outcome).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('sendReviewUpdateRemovedEmail', () => {
  it('says the original review is still published when it is', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewUpdateRemovedEmail(fakeContext(), {
      to: 'rev@example.com',
      productName: 'Revit',
      reviewTitle: 'Works well',
      reason: 'It offers an incentive.',
      reviewPublished: true,
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toContain('Your review update for Revit was removed');
    const text = String(body.text);
    expect(text).toContain('We removed your update to your review of Revit, "Works well"');
    expect(text).toContain('Moderator note: It offers an incentive.');
    expect(text).toContain('Your original review is still published, unchanged.');
    expect(text).not.toMatch(/appeal|rectify/i);
  });

  it('does not say the review is published when it was removed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendReviewUpdateRemovedEmail(fakeContext(), {
      to: 'rev@example.com',
      productName: 'Revit',
      reviewTitle: 'Works well',
      reason: 'Breach.',
      reviewPublished: false,
    });
    const body = lastBody(fetchSpy);
    expect(String(body.text)).not.toContain('still published');
    expect(String(body.html)).not.toContain('still published');
  });
});

// AECI-1367: one variant, because every approval lands on Free. Three blocks: sign in,
// what Free includes, how Managed works.
describe('sendClaimApprovedEmail', () => {
  const SITE = { PUBLIC_SITE_URL: 'https://aecintegrations.com' };
  const SIGN_IN = 'https://aecintegrations.com/auth/login?return=%2Fvendor';

  it('names the vendor, has the sign-in link and the three blocks, and no attestations line', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendClaimApprovedEmail(fakeContext(SITE), {
      to: 'owner@vendor.com',
      vendorName: 'Autodesk, Inc.',
      invited: false,
    });

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('owner@vendor.com');
    expect(body.subject).toBe('Your claim for Autodesk, Inc. is approved');
    const text = String(body.text);
    const html = String(body.html);
    expect(text).toContain('You can now manage Autodesk, Inc. on AEC Integrations.');
    expect(html).toContain('<strong>Autodesk, Inc.</strong>');
    // Block 1: sign in, through the sign-in page.
    expect(text).toContain(`Sign in: ${SIGN_IN}`);
    expect(text).toContain('Sign in with your existing account');
    // Block 2: what Free includes.
    expect(text).toContain('The Free plan includes your company details');
    // Block 3: how Managed works, with no price.
    expect(text).toContain("subscriptions on your company's billing account");
    expect(text).toContain('each subscription goes on one product');
    // AECI-2435: a member seat cannot open Billing, so the line names the owner seat.
    expect(text).toContain(
      'An owner seat can put a subscription on a product later, from Billing in the vendor portal.',
    );
    expect(text).not.toContain('You can subscribe');
    expect(text).not.toMatch(/\$\d/);
    // No Managed-only promise, and no AECI-1215 Managed variant.
    expect(text).not.toContain('attestation');
    // Account-state framing, not a product endorsement (no pay-for-placement).
    expect(text).toContain(
      'payment never changes the order in which products are listed or returned in search',
    );
    expect(text).not.toContain('where you rank or appear');
    expect(sendTags()).toEqual([['outcome:sent', 'template:claim-approved']]);
    expect(text).not.toContain('—');
    expect(text).not.toContain('The AEC Integrations team');
  });

  it('renders through the house layout with the sign-in page as its one button', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimApprovedEmail(fakeContext(SITE), {
      to: 'owner@vendor.com',
      vendorName: 'Autodesk, Inc.',
      invited: false,
    });

    const html = String(lastBody(fetchSpy).html);
    expect(html).toContain('max-width:600px');
    expect(html).toContain('https://www.aecintegrations.com/branding/email-logo-banner.png');
    expect(html).toContain('>Sign in</a>');
    expect(html).toContain('v:roundrect');
    expect(html).not.toContain('#27272a');
    // One button.
    expect(html.match(/display:inline-block;background-color:#1e3a2f/g)).toHaveLength(1);
    // Never a one-time sign-in link: the destination is the page.
    expect(html).toContain('href="https://aecintegrations.com/auth/login?return=%2Fvendor&amp;');
  });

  it('tells an invited (just-provisioned) claimant that the account exists', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimApprovedEmail(fakeContext(SITE), {
      to: 'owner@vendor.com',
      vendorName: 'Globex',
      invited: true,
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('We created an account for this email address.');
    expect(text).toContain('Sign in from the sign-in page with this address');
    expect(text).not.toContain('existing account');
  });

  it('names the sign-in page and has no button when PUBLIC_SITE_URL is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimApprovedEmail(fakeContext(), {
      to: 'owner@vendor.com',
      vendorName: 'Globex',
      invited: true,
    });
    const body = lastBody(fetchSpy);
    const text = String(body.text);
    expect(text).toContain('the AEC Integrations sign-in page');
    expect(text).not.toContain('/auth/login');
    expect(text).not.toContain('/vendor');
    expect(String(body.html)).not.toContain('v:roundrect');
  });

  it('skips when the recipient is undefined', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(
      await sendClaimApprovedEmail(fakeContext(), {
        to: undefined,
        vendorName: 'Globex',
        invited: false,
      }),
    ).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // AECI-1283 (`VENDOR_PROGRAM_PAGE_SPEC.md` §2.4): one line links the public vendor
  // page. An inline link, so sign-in stays the one button.
  it('links /vendor-program in one inline line', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimApprovedEmail(fakeContext(SITE), {
      to: 'owner@vendor.com',
      vendorName: 'Globex',
      invited: false,
    });
    const body = lastBody(fetchSpy);
    const text = String(body.text);
    const html = String(body.html);
    expect(text).toContain(
      'See what each plan includes on our page for software vendors: https://aecintegrations.com/vendor-program',
    );
    expect(text.split('/vendor-program')).toHaveLength(2);
    expect(html).toContain(
      'href="https://aecintegrations.com/vendor-program?utm_source=email&amp;utm_campaign=claim-approved"',
    );
    expect(html).toContain('>our page for software vendors</a>.');
  });

  it('omits the /vendor-program line when PUBLIC_SITE_URL is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimApprovedEmail(fakeContext(), {
      to: 'owner@vendor.com',
      vendorName: 'Globex',
      invited: false,
    });
    const body = lastBody(fetchSpy);
    expect(String(body.text)).not.toContain('vendor-program');
    expect(String(body.html)).not.toContain('vendor-program');
  });

  // AECI-1437: the button lands them in /vendor once. The copy says where the portal
  // lives for every later visit, in both identity variants, as an inline link.
  it.each([true, false])(
    'says where the vendor portal lives after sign-in (invited: %s)',
    async (invited) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
      await sendClaimApprovedEmail(fakeContext(SITE), {
        to: 'owner@vendor.com',
        vendorName: 'Globex',
        invited,
      });
      const body = lastBody(fetchSpy);
      const text = String(body.text);
      const html = String(body.html);
      expect(text).toContain(
        'Later, open your vendor portal from the account menu at the top right of any page. On a phone, it is in the menu at the top right. You can also go to https://aecintegrations.com/vendor?utm_source=email&utm_campaign=claim-approved',
      );
      expect(html).toContain(
        'href="https://aecintegrations.com/vendor?utm_source=email&amp;utm_campaign=claim-approved"',
      );
      expect(html).toContain('>aecintegrations.com/vendor</a>.');
      // Still one button: the portal line is an inline link.
      expect(html.match(/display:inline-block;background-color:#1e3a2f/g)).toHaveLength(1);
    },
  );

  it('names only the account menu when PUBLIC_SITE_URL is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimApprovedEmail(fakeContext(), {
      to: 'owner@vendor.com',
      vendorName: 'Globex',
      invited: false,
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain(
      'Later, open your vendor portal from the account menu at the top right of any page. On a phone, it is in the menu at the top right.',
    );
    expect(text).not.toContain('You can also go to');
  });

  it('the decision seam names the granted vendor, not the claimed product', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimDecisionEmail(fakeContext(), {
      decision: 'approved',
      to: 'owner@vendor.com',
      targetName: 'Revit',
      vendorName: 'Autodesk, Inc.',
      identityOutcome: 'invited',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your claim for Autodesk, Inc. is approved');
    expect(String(body.text)).toContain('We created an account');
  });

  it('the decision seam falls back to the target name without a vendor name', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimDecisionEmail(fakeContext(), {
      decision: 'approved',
      to: 'owner@vendor.com',
      targetName: 'Globex',
      identityOutcome: 'linked',
    });
    expect(lastBody(fetchSpy).subject).toBe('Your claim for Globex is approved');
  });
});

describe('sendClaimRejectedEmail', () => {
  it('sends a neutral rejection that never echoes an internal reviewer note', async () => {
    // The email takes no reviewer reason: the reviewer's decision note is internal
    // (audit only), so nothing they type can reach the claimant (§9). Its only
    // `reason` is a system fact about the recipient's account (AECI-1420).
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendClaimRejectedEmail(fakeContext(), {
      to: 'owner@vendor.com',
      vendorName: 'Autodesk, Inc.',
    });

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your claim for Autodesk, Inc. was not approved');
    const text = String(body.text);
    expect(text).toContain("weren't able to approve it");
    expect(text).toContain('submit a new claim');
    expect(sendTags()).toEqual([['outcome:sent', 'template:claim-rejected']]);
    // Voice guard. No shim needed any more: the house layout carries no sign-off, so
    // the only em dash this template ever held is gone.
    expect(text).not.toContain('—');
    expect(text).not.toContain('The AEC Integrations team');
  });

  // AECI-924 — migrated alongside its `claim-approved` sibling, so one claimant cannot
  // get a branded email on approval and an unbranded one on rejection.
  it('renders through the house layout, not the legacy bare-paragraph shell', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimRejectedEmail(fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }), {
      to: 'owner@vendor.com',
      vendorName: 'Autodesk, Inc.',
    });

    const html = String(lastBody(fetchSpy).html);
    expect(html).toContain('max-width:600px');
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).not.toContain('#27272a');
  });

  it('offers no button, because a rejection has no action the §9 AC permits', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    // Even WITH a public host, which is what would otherwise produce a CTA.
    await sendClaimRejectedEmail(fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }), {
      to: 'owner@vendor.com',
      vendorName: 'Globex',
    });

    const body = lastBody(fetchSpy);
    expect(String(body.html)).not.toContain('v:roundrect');
    expect(String(body.html)).not.toContain('Or paste this into your browser');
    expect(String(body.text)).not.toContain('http');
    // AECI-1283: the vendor page link is claim-approved only.
    expect(String(body.html)).not.toContain('vendor-program');
  });

  it('still carries no reviewer note and no table to hide one in', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimRejectedEmail(fakeContext(), { to: 'owner@vendor.com', vendorName: 'Globex' });

    const body = lastBody(fetchSpy);
    // The §9 guarantee is structural: the send takes no free-text reason at all (its
    // `reason` is a closed union of system facts, AECI-1420), and the rendered body
    // carries no row the migration could have given one to.
    expect(String(body.html)).not.toContain('border-top:1px solid #d4d4d8');
    expect(String(body.text).split('\n\n')).toEqual([
      'Your claim for Globex was not approved',
      "Thank you for your claim for Globex. After review, we weren't able to approve it.",
      "If you represent this vendor, you're welcome to submit a new claim with more detail.",
      OPERATOR_POSTAL_ADDRESS,
    ]);
  });

  it('skips when the recipient is undefined', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(
      await sendClaimRejectedEmail(fakeContext(), {
        to: undefined,
        vendorName: 'Globex',
      }),
    ).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('sendClaimRejectedEmail reasoned variant (AECI-1420)', () => {
  it('names the company the address already manages and says to use another address', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimRejectedEmail(fakeContext(), {
      to: 'dana@globex.com',
      vendorName: 'Acme',
      reason: { kind: 'other_vendor', otherVendorName: 'Globex' },
    });

    const body = lastBody(fetchSpy);
    // The subject is the same for every variant.
    expect(body.subject).toBe('Your claim for Acme was not approved');
    expect(String(body.text).split('\n\n')).toEqual([
      'Your claim for Acme was not approved',
      'Your address already manages Globex on AEC Integrations. One account belongs to one company, so this request to manage Acme was declined automatically.',
      'To manage Acme as well, send the request from a different work address.',
      // It goes at submit to a typed, unverified address, like the receipt.
      'If you did not send this, you can ignore this email. Nothing changed on any account.',
      OPERATOR_POSTAL_ADDRESS,
    ]);
    expect(String(body.html)).toContain('<strong>Globex</strong>');
    expect(String(body.text)).not.toContain('—');
  });

  it('escapes the other company name in the HTML part', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimRejectedEmail(fakeContext(), {
      to: 'dana@globex.com',
      vendorName: 'Acme',
      reason: { kind: 'other_vendor', otherVendorName: '<b>Globex</b>' },
    });
    expect(String(lastBody(fetchSpy).html)).toContain('&lt;b&gt;Globex&lt;/b&gt;');
  });

  it('falls back to "another company" when the name is blank', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimRejectedEmail(fakeContext(), {
      to: 'dana@globex.com',
      vendorName: 'Acme',
      reason: { kind: 'other_vendor', otherVendorName: ' ' },
    });
    expect(String(lastBody(fetchSpy).text)).toContain(
      'Your address already manages another company on AEC Integrations.',
    );
  });

  it('tells a staff account it cannot hold a vendor seat', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimRejectedEmail(fakeContext(), {
      to: 'ops@aecintegrations.com',
      vendorName: 'Acme',
      reason: { kind: 'already_admin' },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your claim for Acme was not approved');
    const text = String(body.text);
    expect(text).toContain('Your address is an AEC Integrations staff account.');
    expect(text).toContain('A staff account cannot hold a vendor seat');
    expect(text).not.toContain('already manages');
    expect(text).toContain(
      'If you did not send this, you can ignore this email. Nothing changed on any account.',
    );
  });

  it('the plain variant carries no ignore line: it answers a claim a person decided', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimRejectedEmail(fakeContext(), { to: 'dana@globex.com', vendorName: 'Acme' });
    expect(String(lastBody(fetchSpy).text)).not.toContain('If you did not send this');
  });

  it('the decision seam passes the system reason through', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimDecisionEmail(fakeContext(), {
      decision: 'rejected',
      to: 'dana@globex.com',
      targetName: 'Acme',
      reason: { kind: 'other_vendor', otherVendorName: 'Globex' },
    });
    expect(String(lastBody(fetchSpy).text)).toContain('Your address already manages Globex');
  });

  it('the decision seam without a reason sends the plain variant', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimDecisionEmail(fakeContext(), {
      decision: 'rejected',
      to: 'dana@globex.com',
      targetName: 'Acme',
    });
    expect(String(lastBody(fetchSpy).text)).toContain("weren't able to approve it");
  });
});

describe('claimAutoRejectedAlertLine (AECI-1420)', () => {
  it('names the company for a seat elsewhere, and has the staff wording', () => {
    expect(claimAutoRejectedAlertLine({ kind: 'other_vendor', otherVendorName: 'Globex' })).toBe(
      'Rejected automatically: the address already holds a seat on Globex.',
    );
    expect(claimAutoRejectedAlertLine({ kind: 'already_admin' })).toBe(
      'Rejected automatically: the address is an AECi staff account, which cannot hold a vendor seat.',
    );
  });
});

describe('sendAccountDeletionEmail', () => {
  it('confirms deletion to the captured recipient', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendAccountDeletionEmail(fakeContext(), { to: 'gone@example.com' });

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('gone@example.com');
    expect(body.subject).toBe('Your AEC Integrations account has been deleted');
    expect(String(body.text)).toContain('deleted');
  });

  it('renders on the house layout with the postal address and no sign-off (AECI-1611)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendAccountDeletionEmail(fakeContext(), { to: 'gone@example.com' });

    const body = lastBody(fetchSpy);
    const text = String(body.text);
    const html = String(body.html);
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).toContain(OPERATOR_POSTAL_ADDRESS);
    expect(text.endsWith(`\n\n${OPERATOR_POSTAL_ADDRESS}`)).toBe(true);
    expect(text.split('\n\n')[0]).toBe('Your AEC Integrations account has been deleted');
    expect(`${text}${html}`).not.toContain('The AEC Integrations team');
    expect(`${text}${html}`).not.toContain('—');
  });
});

describe('sendMailingListWelcomeEmail', () => {
  it('promises no future mail: no new-tools line, and the footer names the list (AECI-1205)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendMailingListWelcomeEmail(fakeContext(), { to: 'sub@example.com' });
    const text = String(lastBody(fetchSpy).text);
    // No PUBLIC_SITE_URL: the fallback used to read "We'll also email you as new
    // tools and reviews land in the directory." No newsletter sender exists.
    expect(text).not.toContain('new tools and reviews land');
    expect(text).not.toContain('stop these updates');
    expect(text).toContain('The best next step is to browse the directory');
    // No host, so no opt-out line, and never the unowned `unsubscribe@` mailbox (AECI-1220).
    expect(text).not.toContain('You are on the AEC Integrations mailing list');
    expect(text).not.toContain('unsubscribe@');

    await sendMailingListWelcomeEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      { to: 'sub@example.com', token: 'tok-123' },
    );
    const body = lastBody(fetchSpy);
    // The opt-out is the small print's note link (AECI-1611).
    expect(String(body.text)).toContain(
      'You are on the AEC Integrations mailing list.\nUnsubscribe: https://aecintegrations.com/unsubscribe?token=tok-123',
    );
    expect(String(body.html)).toContain('You are on the AEC Integrations mailing list.');
  });

  it('welcomes the subscriber, links the directory, and carries the tokenized one-click unsubscribe (AECI-537)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendMailingListWelcomeEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      { to: 'sub@example.com', token: 'tok-123' },
    );

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('sub@example.com');
    expect(body.subject).toBe('Welcome to AEC Integrations');
    expect(String(body.text)).toContain('directory and review platform');
    expect(String(body.text)).toContain('https://aecintegrations.com/products');
    expect(String(body.html)).toContain('https://aecintegrations.com/products');
    // In-body opt-out now links the /unsubscribe page (token in the query).
    expect(String(body.text)).toContain('https://aecintegrations.com/unsubscribe?token=tok-123');
    expect(String(body.html)).toContain('https://aecintegrations.com/unsubscribe?token=tok-123');
    // RFC 8058 one-click: the https target alone (through the SSR passthrough), plus
    // the List-Unsubscribe-Post header. No mailto since AECI-1220.
    const headers = body.headers as Record<string, string>;
    expect(headers['List-Unsubscribe']).toBe(
      '<https://aecintegrations.com/api/unsubscribe?token=tok-123>',
    );
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    // Voice guard: no em dash anywhere, now the legacy sign-off is gone (AECI-1611).
    expect(`${String(body.text)}${String(body.html)}`).not.toContain('—');
  });

  it('renders on the house layout: postal address, CTA, unsubscribe link and one-click headers (AECI-1611)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendMailingListWelcomeEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      { to: 'sub@example.com', token: 'tok-123' },
    );

    const body = lastBody(fetchSpy);
    const text = String(body.text);
    const html = String(body.html);
    // The CAN-SPAM line, in both parts. The text part ends with it.
    expect(html).toContain(`>${OPERATOR_POSTAL_ADDRESS}</td>`);
    expect(text.endsWith(`\n\n${OPERATOR_POSTAL_ADDRESS}`)).toBe(true);
    // The house shell, and no legacy sign-off.
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(`${text}${html}`).not.toContain('The AEC Integrations team');
    // The directory is the one CTA, tagged like every other site link.
    expect(text).toMatch(/Browse the directory: https:\/\/aecintegrations\.com\/products\?/);
    // The unsubscribe page is the note link, untagged, in both parts.
    expect(text).toContain('Unsubscribe: https://aecintegrations.com/unsubscribe?token=tok-123\n');
    expect(html).toContain('href="https://aecintegrations.com/unsubscribe?token=tok-123"');
    const headers = body.headers as Record<string, string>;
    expect(headers['List-Unsubscribe']).toBe(
      '<https://aecintegrations.com/api/unsubscribe?token=tok-123>',
    );
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('carries the postal address and no CTA or opt-out when there is no host (AECI-1611)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendMailingListWelcomeEmail(fakeContext(), { to: 'sub@example.com', token: 'tok-123' });
    const body = lastBody(fetchSpy);
    expect(String(body.html)).toContain(OPERATOR_POSTAL_ADDRESS);
    expect(String(body.text).endsWith(`\n\n${OPERATOR_POSTAL_ADDRESS}`)).toBe(true);
    expect(String(body.text)).not.toContain('Browse the directory:');
    expect(String(body.text)).not.toContain('Unsubscribe');
  });

  it('carries no opt-out header or line, and no mailto, when there is no token (AECI-1220)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendMailingListWelcomeEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      {
        to: 'sub@example.com',
      },
    );

    const body = lastBody(fetchSpy);
    expect(body.headers).toBeUndefined();
    expect(String(body.text)).not.toContain('unsubscribe@');
    expect(String(body.text)).not.toContain('/unsubscribe?token=');
  });

  it('omits the directory + page links (no dead host) when PUBLIC_SITE_URL is absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendMailingListWelcomeEmail(fakeContext(), { to: 'sub@example.com', token: 'tok-123' });
    const body = lastBody(fetchSpy);
    expect(String(body.text)).not.toContain('/products');
    // Without a host there is no page or one-click link, and no header at all.
    expect(String(body.text)).not.toContain('/unsubscribe');
    expect(body.headers).toBeUndefined();
  });

  it('sends the operator a separate COPY: with no bcc, no unsubscribe headers and a dud token', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendMailingListWelcomeEmail(
      fakeContext({
        PUBLIC_SITE_URL: 'https://aecintegrations.com',
        EMAIL_BCC: 'support@aecintegrations.com',
      }),
      { to: 'sub@example.com', token: 'tok-123' },
    );

    expect(outcome).toBe('sent');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const bodyAt = (i: number) =>
      JSON.parse(String((fetchSpy.mock.calls[i]![1] as RequestInit).body)) as Record<
        string,
        unknown
      >;
    // First the subscriber, with their real opt-out and no bcc riding along.
    const user = bodyAt(0);
    expect(user.to).toBe('sub@example.com');
    expect(user).not.toHaveProperty('bcc');
    expect(String(user.text)).toContain('/unsubscribe?token=tok-123');
    // Then the operator copy: same layout, nothing that can opt the subscriber out.
    const copy = bodyAt(1);
    expect(copy.to).toEqual(['support@aecintegrations.com']);
    expect(copy.subject).toBe('COPY: Welcome to AEC Integrations');
    expect(copy).not.toHaveProperty('headers');
    expect(String(copy.text)).not.toContain('tok-123');
    expect(String(copy.html)).not.toContain('tok-123');
    expect(String(copy.text)).toContain('/unsubscribe?token=operator-copy');
    // Same body, except the token and the link tag's campaign, which names the copy
    // (AECI-1209). Neither send here has a ledger, so neither link carries `n`.
    expect(String(copy.text)).toBe(
      String(user.text)
        .replace('tok-123', 'operator-copy')
        .replace(
          'utm_campaign=mailing-list-welcome',
          'utm_campaign=mailing-list-welcome-operator-copy',
        ),
    );
    // One count per recipient send; the copy is not counted.
    expect(sendTags()).toEqual([['outcome:sent', 'template:mailing-list-welcome']]);
  });

  it('sends no operator copy when the subscriber send fails', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('bad', { status: 422 }));
    const outcome = await sendMailingListWelcomeEmail(
      fakeContext({
        EMAIL_BCC: 'support@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://aecintegrations.com',
      }),
      { to: 'sub@example.com', token: 'tok-123' },
    );
    expect(outcome).toBe('failed');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps the subscriber outcome when the operator copy fails', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(ok())
      .mockRejectedValueOnce(new Error('network down'));
    const outcome = await sendMailingListWelcomeEmail(
      fakeContext({
        EMAIL_BCC: 'support@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://aecintegrations.com',
      }),
      { to: 'sub@example.com', token: 'tok-123' },
    );
    expect(outcome).toBe('sent');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('skips when the subscriber email is undefined', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await sendMailingListWelcomeEmail(fakeContext(), { to: undefined })).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// AECI-1199: the id a sender names is the registry entry, and it reaches the metric.
describe('notification registry ids on the aeci.email.send metric', () => {
  const invite = {
    to: 'colleague@globex.com',
    vendorName: 'Globex Inc',
    invitedByName: 'Dana Ortiz',
    token: 'tok_abc123',
    expiresAt: '2026-10-01T12:00:00.000Z',
  };
  const env = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };

  it('tags a seat-invite re-send with its own registry id, end to end through the seam', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendSeatInvite(fakeContext(env), {
      ...invite,
      notification: 'vendor-seat-invite-resend',
    });
    expect(sendTags()).toEqual([['outcome:sent', 'template:vendor-seat-invite-resend']]);
  });

  it('tags a first seat invite with the base id', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendSeatInvite(fakeContext(env), { ...invite, notification: 'vendor-seat-invite' });
    expect(sendTags()).toEqual([['outcome:sent', 'template:vendor-seat-invite']]);
  });

  it('tags a cron digest with its registry id through recordEmailSend', () => {
    recordEmailSend(fakeContext(), 'suppressed', 'digest-analytics');
    expect(sendTags()).toEqual([['outcome:suppressed', 'template:digest-analytics']]);
  });
});

describe('sendVendorSeatInviteEmail', () => {
  const invite = {
    to: 'colleague@globex.com',
    vendorName: 'Globex Inc',
    invitedByName: 'Dana Ortiz',
    token: 'tok_abc123',
    expiresAt: '2026-10-01T12:00:00.000Z',
  };
  const env = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };

  it('names the inviter and the company, so it does not read as a cold grant', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendVendorSeatInviteEmail(fakeContext(env), invite);

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('colleague@globex.com');
    expect(body.subject).toBe("You're invited to manage Globex Inc on AEC Integrations");
    const text = String(body.text);
    expect(text).toContain('Dana Ortiz invited you');
    expect(text).toContain('Globex Inc');
  });

  it('states the address the link is bound to, turning the likeliest failure into an instruction', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSeatInviteEmail(fakeContext(env), invite);
    expect(String(lastBody(fetchSpy).text)).toContain(
      'The invite is tied to colleague@globex.com. Sign in with that address to accept it.',
    );
  });

  it('says the link expires, because an invite is not a standing grant', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSeatInviteEmail(fakeContext(env), invite);
    expect(String(lastBody(fetchSpy).text)).toContain('This link expires on');
  });

  // AECI-924 — this is the template the shell mattered most for. Every anti-phishing
  // move in the copy was undercut by a bare grey page with a naked inline link.
  it('renders through the house layout and names the sender in the body', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSeatInviteEmail(fakeContext(env), invite);

    const html = String(lastBody(fetchSpy).html);
    expect(html).toContain('max-width:600px');
    expect(html).toContain(EMAIL_LOGO_URL);
    // Twice: the logo alt text and the wordmark row. Corporate mail security blocks
    // images by default, and an email that never names its sender in text reads as
    // phishing to exactly this audience.
    expect(html.match(/AEC Integrations/g)?.length).toBeGreaterThan(1);
    expect(html).not.toContain('#27272a');
  });

  it('promotes the redeem link to the CTA and still spells the URL out', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSeatInviteEmail(fakeContext(env), invite);

    const body = lastBody(fetchSpy);
    const link = 'https://www.aecintegrations.com/vendor/invite/tok_abc123';
    expect(String(body.html)).toContain(`>Accept your invite</a>`);
    // The paste-able copy matters more here than anywhere: the recipient is being
    // asked to trust a link from a directory they may not know.
    expect(String(body.html)).toContain('Or paste this into your browser');
    expect(String(body.html)).toContain(link);
    expect(String(body.text)).toContain(`Accept your invite: ${link}`);
  });

  it('carries no sign-off and no em dash', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSeatInviteEmail(fakeContext(env), invite);
    const text = String(lastBody(fetchSpy).text);
    expect(text).not.toContain('The AEC Integrations team');
    expect(text).not.toContain('—');
  });

  it('skips entirely without PUBLIC_SITE_URL, rather than inviting with nowhere to go', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    expect(await sendVendorSeatInviteEmail(fakeContext(), invite)).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('sendStaleClaimTicketAlert', () => {
  const row = {
    requestId: 'req-1',
    kind: 'claim' as const,
    identifier: 'AECI-900',
    title: 'Claim: Procore (product)',
    issueUrl: 'https://linear.app/aec/issue/AECI-900/claim',
    adminUrl: 'https://www.aecintegrations.com/admin/claims/req-1',
    stateName: 'Backlog',
    submitterEmail: 'vendor@example.com',
    targetName: 'Procore',
    ageMinutes: 1500,
  };

  it('sends from production only: suppressed on staging, no fetch (AECI-1220)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await sendStaleClaimTicketAlert(fakeContext({ ENV: 'staging' }), {
      to: 'support@aecintegrations.com',
      rows: [row],
    });
    expect(outcome).toBe('suppressed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('carries both links, because they answer different questions', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [row],
    });

    const body = lastBody(fetchSpy);
    expect(body.to).toBe('support@aecintegrations.com');
    expect(body.subject).toBe('[AECi] 1 claim ticket un-started after 24h');
    const text = String(body.text);
    // Linear is where you accept the work; admin is where the evidence is.
    expect(text).toContain('https://linear.app/aec/issue/AECI-900/claim');
    expect(text).toContain('https://www.aecintegrations.com/admin/claims/req-1');
    expect(text).toContain('AECI-900');
    expect(text).toContain('Backlog');
    expect(text).toContain('Procore');
  });

  it('pluralizes and says nothing is broken, because nothing is', async () => {
    // The wording matters: this is not an infrastructure alarm. Since AECI-1220 it
    // lands in the same support inbox as the stuck-request alert, so the copy carries
    // the distinction alone.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [row, { ...row, requestId: 'req-2', identifier: 'AECI-901' }],
    });

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] 2 claim tickets un-started after 24h');
    expect(String(body.text)).toContain('nothing is broken');
  });

  it('says a closed-in-Linear row is still undecided, and where to decide it (AECI-1421)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [{ ...row, stateName: 'Done', closedInLinear: true }],
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Closed in Linear');
    expect(text).toContain('Done, but the claim is still undecided. Grant or Reject it on AECi.');
    expect(text).toContain('closing the ticket does not grant or reject the claim');
    expect(text).not.toContain('Still in');
  });

  it('adds no closed-ticket sentence when no row is closed in Linear', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [row],
    });
    expect(String(lastBody(fetchSpy).text)).not.toContain('closing the ticket');
  });

  it('renders a removed target without a dead link', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [{ ...row, targetName: null, issueUrl: null, adminUrl: null }],
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('(target removed)');
    expect(text).not.toContain('Linear:');
    expect(text).not.toContain('Administer:');
  });

  // AECI-924 — the house layout, through `sections`.
  it('renders one headed section per ticket in the house shell', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [row, { ...row, requestId: 'req-2', identifier: 'AECI-901', targetName: 'Globex' }],
    });

    const body = lastBody(fetchSpy);
    expect(String(body.html)).toContain('max-width:600px');
    expect(String(body.html)).not.toContain('border="1"');
    // Two headings, each above its own rows.
    const text = String(body.text);
    expect(text).toContain('Procore (claim)\n  Ticket: AECI-900');
    expect(text).toContain('Globex (claim)\n  Ticket: AECI-901');
  });

  it('splits the ticket key from its title, dropping a banned em dash', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [row],
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Ticket: AECI-900');
    expect(text).toContain('Title: Claim: Procore (product)');
    expect(text).not.toContain('—');
  });

  it('offers the claim queue as the one CTA, since N tickets have no single link', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(
      fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' }),
      { to: 'support@aecintegrations.com', rows: [row] },
    );
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Open the claim queue: https://www.aecintegrations.com/admin/claims');
    // The per-ticket links stay in the rows: they answer different questions.
    expect(text).toContain('https://linear.app/aec/issue/AECI-900/claim');
  });

  it('renders no button when PUBLIC_SITE_URL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStaleClaimTicketAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [row],
    });
    expect(String(lastBody(fetchSpy).text)).not.toContain('Open the claim queue');
  });

  it('skips without a recipient', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendStaleClaimTicketAlert(fakeContext(), {
      to: undefined,
      rows: [row],
    });
    expect(outcome).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('sendCronJobFailedAlert', () => {
  const base = {
    to: 'support@aecintegrations.com',
    job: 'stripe-reconcile',
    reason: 'list subscriptions: network 0',
    failedAt: '2026-11-03T01:15:27.000Z',
    attempts: 4,
  };

  it('names the job, reason, attempts and runbook', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendCronJobFailedAlert(fakeContext(), base);

    const body = lastBody(fetchSpy);
    expect(body.subject).toContain('Scheduled job failed: stripe-reconcile');
    const text = String(body.text);
    expect(text).toContain('list subscriptions: network 0');
    expect(text).toContain('Attempts: 4');
    expect(text).toContain('A scheduled job failed');
    expect(text).not.toContain('Detail:');
  });

  it('escapes the reason in the HTML part and clips a long one', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendCronJobFailedAlert(fakeContext(), {
      ...base,
      reason: `<b>boom</b>${'x'.repeat(2000)}`,
      detail: { job: 'stripe-reconcile', failed: 2 },
    });

    const body = lastBody(fetchSpy);
    expect(String(body.html)).toContain('&lt;b&gt;boom');
    expect(String(body.html)).not.toContain('<b>boom');
    expect(String(body.text)).toContain('(cut, see job_runs)');
    expect(String(body.text)).toContain('"failed":2');
  });
});

describe('sendStripeReconcileAlert', () => {
  const row = {
    subscriptionId: 'sub_1',
    vendorName: 'Acme',
    vendorId: 'v-1',
    status: 'active',
    granted: 0,
    ended: 0,
    banCancelledNow: false,
    acceptanceBackfilled: false,
    billingEmailBackfilled: false,
  };

  it('calls the Stripe object a Stripe plan and the per-product rows subscriptions (AECI-1609)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStripeReconcileAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [{ ...row, granted: 2, ended: 1 }],
    });

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] Stripe reconcile changed 1 Stripe plan');
    const text = String(body.text);
    expect(text).toContain('The daily Stripe reconcile changed 1 Stripe plan.');
    expect(text).toContain('Stripe plan: sub_1');
    expect(text).toContain('Subscriptions granted: 2');
    expect(text).toContain('Subscriptions ended: 1');
    expect(text).toContain('The subscriptions now match Stripe.');
  });

  it('names a ban-dead subscription the run cancelled now (AECI-1589)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStripeReconcileAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [{ ...row, banCancelledNow: true }],
    });
    expect(String(lastBody(fetchSpy).text)).toContain('cancelled now, the vendor is banned');
  });

  it('names a backfilled acceptance and billing email in the subscription detail', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStripeReconcileAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [{ ...row, acceptanceBackfilled: true, billingEmailBackfilled: true }],
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Acceptance');
    expect(text).toContain('backfilled from the Checkout Session');
    expect(text).toContain('Billing email');
    expect(text).toContain('set from the Checkout Session');
  });

  it('leaves both lines out when nothing was backfilled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStripeReconcileAlert(fakeContext(), {
      to: 'support@aecintegrations.com',
      rows: [{ ...row, granted: 1 }],
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).not.toContain('Checkout Session');
  });
});

describe('sendStuckRequestAdminAlert', () => {
  it('digests the stuck rows and pluralizes the subject', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(fakeContext(), {
      to: 'ops@aecintegrations.com',
      rows: [
        {
          requestId: 'req-1',
          kind: 'claim',
          targetType: 'vendor',
          targetName: 'Globex Inc',
          ageMinutes: 95,
        },
        {
          requestId: 'req-2',
          kind: 'correction',
          targetType: 'product',
          targetName: null,
          ageMinutes: 40,
        },
      ],
    });

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] 2 requests stuck in the Linear pipeline');
    const text = String(body.text);
    expect(text).toContain('req-1');
    expect(text).toContain('Globex Inc');
    expect(text).toContain('(target removed)'); // null targetName
  });

  it('uses the singular subject for one row', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(fakeContext(), {
      to: 'ops@aecintegrations.com',
      rows: [
        {
          requestId: 'req-1',
          kind: 'claim',
          targetType: 'vendor',
          targetName: 'X',
          ageMinutes: 90,
        },
      ],
    });
    expect(lastBody(fetchSpy).subject).toBe('[AECi] 1 request stuck in the Linear pipeline');
  });

  // ── AECI-854: the alert has to be actionable from the inbox ──

  it('names the cause in the subject when every row shares one', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(fakeContext(), {
      to: 'ops@aecintegrations.com',
      rows: [
        {
          requestId: 'req-1',
          kind: 'claim',
          targetType: 'product',
          targetName: 'Procore Project Management',
          targetSlug: 'procore-project-management',
          ageMinutes: 62,
          retried: true,
          reason: 'no_api_key',
        },
      ],
    });

    const body = lastBody(fetchSpy);
    // The whole triage, visible in the inbox list without opening anything.
    expect(body.subject).toBe('[AECi] 1 request stuck in the Linear pipeline (no_api_key)');
  });

  it('carries the cause, its gloss, the age and real links in the body', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      {
        to: 'ops@aecintegrations.com',
        rows: [
          {
            requestId: 'req-1',
            kind: 'claim',
            targetType: 'product',
            targetName: 'Procore Project Management',
            targetSlug: 'procore-project-management',
            ageMinutes: 190,
            retried: true,
            reason: 'no_api_key',
          },
        ],
      },
    );

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('no_api_key');
    expect(text).toContain('Set the secret'); // the gloss, not just the raw token
    expect(text).toContain('3h 10m'); // not "190m"
    expect(text).toContain('/admin/requests');
    expect(text).toContain('/products/procore-project-management');
    // The old wording claimed a retry it could not vouch for.
    expect(text).not.toContain('still failing after retries');
  });

  it('says a row was NOT retried rather than claiming it was', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      {
        to: 'ops@aecintegrations.com',
        rows: [
          {
            requestId: 'req-1',
            kind: 'correction',
            targetType: 'product',
            targetName: null,
            targetSlug: null,
            ageMinutes: 70,
            retried: false,
            reason: 'target_missing',
          },
        ],
      },
    );

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('not retried');
    expect(text).toContain('target_missing');
    // No listing link for a target that is gone — a dead link on an alert about a
    // missing row would be its own small lie.
    expect(text).not.toContain('/products/');
  });

  it('omits the subject suffix when rows disagree on the cause', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(fakeContext(), {
      to: 'ops@aecintegrations.com',
      rows: [
        {
          requestId: 'req-1',
          kind: 'claim',
          targetType: 'product',
          targetName: 'A',
          ageMinutes: 70,
          reason: 'no_api_key',
        },
        {
          requestId: 'req-2',
          kind: 'claim',
          targetType: 'product',
          targetName: 'B',
          ageMinutes: 70,
          reason: 'timeout',
        },
      ],
    });

    expect(lastBody(fetchSpy).subject).toBe('[AECi] 2 requests stuck in the Linear pipeline');
  });

  // AECI-924 — the house layout, through `sections`.
  it('renders the house shell with one headed section per stuck row', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      {
        to: 'ops@aecintegrations.com',
        rows: [
          {
            requestId: 'req-1',
            kind: 'claim',
            targetType: 'vendor',
            targetName: 'Globex Inc',
            targetSlug: 'globex',
            ageMinutes: 95,
            retried: true,
            reason: 'timeout',
          },
        ],
      },
    );

    const body = lastBody(fetchSpy);
    expect(String(body.html)).toContain('max-width:600px');
    expect(String(body.html)).not.toContain('border="1"');
    expect(String(body.text)).toContain('Globex Inc (claim)\n  Stuck:');
  });

  it('promotes the request queue to the CTA instead of repeating it per row', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(
      fakeContext({ PUBLIC_SITE_URL: 'https://aecintegrations.com' }),
      {
        to: 'ops@aecintegrations.com',
        rows: [
          {
            requestId: 'req-1',
            kind: 'claim',
            targetType: 'vendor',
            targetName: 'A',
            targetSlug: 'a',
            ageMinutes: 95,
          },
          {
            requestId: 'req-2',
            kind: 'claim',
            targetType: 'vendor',
            targetName: 'B',
            targetSlug: 'b',
            ageMinutes: 95,
          },
        ],
      },
    );

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Open the request queue: https://aecintegrations.com/admin/requests');
    // Once, as the CTA, not once per section.
    expect(text.match(/\/admin\/requests/g)).toHaveLength(1);
    // The per-row listing links are unaffected.
    expect(text).toContain('/vendors/a');
    expect(text).toContain('/vendors/b');
  });

  it('glosses the cause without an em dash PRODUCT.md bans', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendStuckRequestAdminAlert(fakeContext(), {
      to: 'ops@aecintegrations.com',
      rows: [
        {
          requestId: 'req-1',
          kind: 'claim',
          targetType: 'vendor',
          targetName: 'A',
          ageMinutes: 95,
          retried: true,
          reason: 'no_api_key',
        },
      ],
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('no_api_key: no LINEAR_API_KEY on this Worker');
    expect(text).not.toContain('—');
  });
});

describe('sendContestSubmittedNotification (AECI-1132)', () => {
  const CONTEST = {
    contestId: 'contest-7',
    integrationName: 'Revit for MicroStation',
    field: 'owner',
    currentValue: null,
    proposedValue: 'Autodesk',
    reason: 'We built it',
    submitterVendorName: 'Autodesk',
    routeReason: 'owner-field' as const,
    pairSlugs: ['revit', 'microstation'] as const,
  };
  const SITE = {
    SUPPORT_EMAIL: 'support@aecintegrations.com',
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
  };

  it('sends an owner contest to SUPPORT_EMAIL, saying nobody owns it on file', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendContestSubmittedNotification(fakeContext(SITE), CONTEST);

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('support@aecintegrations.com');
    expect(body.subject).toBe('[AECi] Ownership contest: Revit for MicroStation');
    const text = String(body.text);
    expect(text).toContain('Owner on file: none');
    expect(text).toContain('Proposed owner: Autodesk');
    expect(text).toContain('Why AECi decides: Ownership contests always go to AECi');
    expect(text).toContain('Contest id: contest-7');
    expect(text).toContain('https://www.aecintegrations.com/admin/contests');
    expect(text).toContain(
      'https://www.aecintegrations.com/products/microstation/integrations/revit',
    );
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:contest-submitted-alert']);
  });

  it('names the field in the subject of a content contest', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendContestSubmittedNotification(fakeContext(SITE), {
      ...CONTEST,
      field: 'name',
      currentValue: 'Old name',
      proposedValue: 'New name',
      routeReason: 'unclaimed',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] Field contest: name on Revit for MicroStation');
    expect(String(body.text)).toContain('Current value: Old name');
    expect(String(body.text)).toContain('Why AECi decides: No vendor has claimed this integration');
  });

  it('gives the named owner’s own "not ours" its own subject and reason (AECI-1225)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendContestSubmittedNotification(fakeContext(SITE), {
      ...CONTEST,
      currentValue: 'Autodesk',
      proposedValue: null,
      routeReason: 'owner-self-disclaim',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] Not ours: Revit for MicroStation');
    const text = String(body.text);
    expect(text).toContain(
      'Autodesk says it does not own Revit for MicroStation. AECi decides it.',
    );
    expect(text).toContain('Owner on file: Autodesk');
    expect(text).toContain('Proposed owner: none');
    expect(text).toContain(
      'Why AECi decides: The vendor named as owner says it does not own this integration',
    );
  });

  it('skips (no fetch) when SUPPORT_EMAIL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    expect(await sendContestSubmittedNotification(fakeContext(), CONTEST)).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('escapes HTML in the vendor-supplied reason and names', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendContestSubmittedNotification(fakeContext(SITE), {
      ...CONTEST,
      submitterVendorName: '<b>Evil</b>',
      reason: '<script>alert(1)</script>',
    });
    const html = String(lastBody(fetchSpy).html);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Evil</b>');
  });
});

describe('sendClaimSubmittedNotification', () => {
  const CLAIM = {
    requestId: 'req-9',
    targetName: 'Globex Inc',
    targetType: 'vendor' as const,
    slug: 'globex',
    submitterEmail: 'ops@globex.com',
    submitterName: 'Dana Ops',
    submitterTitle: 'VP Product',
    submitterLinkedinUrl: 'https://www.linkedin.com/in/dana-ops',
    domainMatch: 'match',
    duplicateOfRequestId: null,
  };

  it('sends to SUPPORT_EMAIL with the target in the subject and both signals in the body', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendClaimSubmittedNotification(
      fakeContext({
        SUPPORT_EMAIL: 'support@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
      }),
      CLAIM,
    );

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('support@aecintegrations.com');
    expect(body.subject).toBe('[AECi] New vendor claim: Globex Inc');
    const text = String(body.text);
    expect(text).toContain('ops@globex.com');
    expect(text).toContain('Domain match: match');
    expect(text).toContain('Possible duplicate: no');
    expect(text).toContain('req-9');
    // AECI-847: the reviewer reads the identity signal off the alert, not just Linear.
    expect(text).toContain('LinkedIn: https://www.linkedin.com/in/dana-ops');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:claim-submitted-alert']);
    // AECI-1283: the vendor page link is claim-approved only; this goes to support.
    expect(text).not.toContain('vendor-program');
    expect(String(body.html)).not.toContain('vendor-program');
  });

  // AECI-2428: an offer-approved claim must never read as one waiting for review.
  it('says loudly that a claim offer already approved the claim', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({
        SUPPORT_EMAIL: 'support@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
      }),
      { ...CLAIM, claimOffer: { label: 'BuildTech intro', outcome: 'approved' } },
    );
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] Vendor claim already approved (claim offer): Globex Inc');
    const text = String(body.text);
    expect(text).toContain('Claim already approved for Globex Inc');
    expect(text).toContain('ALREADY APPROVED. A claim offer approved this claim on submit.');
    expect(text).toContain('Status: Already approved by a claim offer');
    expect(text).toContain('Claim offer: BuildTech intro');
    expect(text).toContain('Linear issue: none. A claim a claim offer approved');
    expect(text).toContain('View the approved claim');
    expect(text).not.toContain('Review the claim');
    expect(String(body.html)).toContain('<strong>ALREADY APPROVED.');
  });

  it('says a failed claim offer approval needs review', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...CLAIM, claimOffer: { label: null, outcome: 'approval_failed' } },
    );
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] New vendor claim: Globex Inc');
    const text = String(body.text);
    expect(text).toContain('NEEDS REVIEW. A claim offer should have approved this claim');
    expect(text).toContain('Claim offer: no label');
  });

  it('says the LinkedIn profile was not supplied rather than omitting the row', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...CLAIM, submitterLinkedinUrl: null },
    );
    expect(String(lastBody(fetchSpy).text)).toContain('LinkedIn: not supplied');
  });

  it('links a vendor target at /vendors and a product target at /products', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const ctx = fakeContext({
      SUPPORT_EMAIL: 'support@aecintegrations.com',
      PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    });

    await sendClaimSubmittedNotification(ctx, CLAIM);
    expect(String(lastBody(fetchSpy).text)).toContain(
      'https://www.aecintegrations.com/vendors/globex',
    );

    await sendClaimSubmittedNotification(ctx, {
      ...CLAIM,
      targetType: 'product',
      slug: 'acme-cad',
    });
    expect(String(lastBody(fetchSpy).text)).toContain(
      'https://www.aecintegrations.com/products/acme-cad',
    );
  });

  it('surfaces the duplicate id when the probe matched', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...CLAIM, duplicateOfRequestId: 'req-1' },
    );
    expect(String(lastBody(fetchSpy).text)).toContain('Possible duplicate: req-1');
  });

  // AECI-1367: the same neutral flag the /admin/claims row shows.
  it('carries the connector-vendor flag when every product is a connector', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...CLAIM, connectorVendor: true },
    );
    const body = lastBody(fetchSpy);
    expect(String(body.text)).toContain(CONNECTOR_VENDOR_FLAG);
    expect(String(body.text)).toContain('Connector vendor: contact them directly');
    expect(String(body.html)).toContain('Connector vendor: contact them directly');
    // Informational, not a hold instruction.
    expect(String(body.text)).not.toMatch(/do not (grant|approve)/i);
  });

  it.each([false, null, undefined])('omits the connector flag when it is %s', async (flag) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...CLAIM, connectorVendor: flag },
    );
    expect(String(lastBody(fetchSpy).text)).not.toContain('Connector vendor');
  });

  it('omits the links when PUBLIC_SITE_URL is unset rather than emitting a dead host', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      CLAIM,
    );
    const text = String(lastBody(fetchSpy).text);
    expect(text).not.toContain('Review queue');
    expect(text).not.toContain('Listing');
  });

  it('skips (no fetch) when SUPPORT_EMAIL is unset — fail-open, never throws', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendClaimSubmittedNotification(fakeContext(), CLAIM);

    expect(outcome).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sendTags()).toContainEqual(['outcome:skipped', 'template:claim-submitted-alert']);
  });

  it('escapes HTML in the submitter-supplied fields', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...CLAIM, submitterName: '<script>alert(1)</script>' },
    );
    const html = String(lastBody(fetchSpy).html);
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });

  // AECI-924 — the house layout, and the first operator alert on it.
  it('renders the house shell, not the unbranded ops table', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({
        SUPPORT_EMAIL: 'support@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
      }),
      CLAIM,
    );
    const html = String(lastBody(fetchSpy).html);
    expect(html).toContain('max-width:600px');
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).toContain('AEC Integrations');
    // The two tells of the formatter this migrated off.
    expect(html).not.toContain('border="1"');
    expect(html).not.toContain('#27272a');
  });

  it('makes the admin deep link the single CTA rather than a table row', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({
        SUPPORT_EMAIL: 'support@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
      }),
      CLAIM,
    );
    const body = lastBody(fetchSpy);
    expect(String(body.text)).toContain(
      'Review the claim: https://www.aecintegrations.com/admin/claims/req-9',
    );
    // Forest fill (DESIGN.md), and the row it replaced is gone.
    expect(String(body.html)).toContain('background-color:#1e3a2f;color:#ffffff');
    expect(String(body.text)).not.toContain('Administer');
  });

  it('renders no button when PUBLIC_SITE_URL is unset, rather than a dead one', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      CLAIM,
    );
    const body = lastBody(fetchSpy);
    expect(String(body.text)).not.toContain('Review the claim:');
    expect(String(body.html)).not.toContain('Or paste this into your browser');
  });

  it('states the Linear issue is pending without an em dash PRODUCT.md bans', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimSubmittedNotification(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...CLAIM, linearIssueUrl: null },
    );
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Linear issue: not created yet. The reconciliation sweep retries it');
    expect(text).not.toContain('—');
  });
});

// ─── Low-level transport (AECI-241) ─────────────────────────────────────────────

const MSG = {
  notification: 'digest-data-quality' as const,
  from: 'AECi <dq@aecintegrations.com>',
  to: ['a@x.com', 'b@x.com'],
  subject: 'subj',
  text: 'body',
};

const silent = { warn: () => {}, error: () => {} };

describe('sendEmail', () => {
  it('skips (no fetch) when RESEND_API_KEY is unset', async () => {
    const fetchImpl = vi.fn();
    const out = await sendEmail({}, MSG, fetchImpl as unknown as typeof fetch, silent);
    expect(out).toBe('skipped');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('skips when there are no recipients or no sender', async () => {
    const fetchImpl = vi.fn();
    expect(
      await sendEmail(
        { ENV: 'production', RESEND_API_KEY: 'k' },
        { ...MSG, to: [] },
        fetchImpl as unknown as typeof fetch,
        silent,
      ),
    ).toBe('skipped');
    expect(
      await sendEmail(
        { ENV: 'production', RESEND_API_KEY: 'k' },
        { ...MSG, from: '' },
        fetchImpl as unknown as typeof fetch,
        silent,
      ),
    ).toBe('skipped');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts to Resend and returns sent on 2xx', async () => {
    const fetchImpl = vi.fn(
      async (_url: string | URL, _init?: RequestInit) => new Response('{}', { status: 200 }),
    );
    const out = await sendEmail(
      { ENV: 'production', RESEND_API_KEY: 'secret' },
      MSG,
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    expect(out).toBe('sent');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const call = fetchImpl.mock.calls[0]!;
    const init = call[1]!;
    expect(call[0]).toBe('https://api.resend.com/emails');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret');
    const body = JSON.parse(init.body as string) as { to: string[]; subject: string };
    expect(body.to).toEqual(['a@x.com', 'b@x.com']);
    expect(body.subject).toBe('subj');
  });

  it('blind-copies EMAIL_BCC, minus any address already in to', async () => {
    const fetchImpl = vi.fn(
      async (_url: string | URL, _init?: RequestInit) => new Response('{}', { status: 200 }),
    );
    await sendEmail(
      {
        ENV: 'production',
        RESEND_API_KEY: 'secret',
        EMAIL_BCC: 'support@aecintegrations.com, A@x.com',
      },
      MSG,
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    const body = JSON.parse(fetchImpl.mock.calls[0]![1]!.body as string) as { bcc?: string[] };
    expect(body.bcc).toEqual(['support@aecintegrations.com']);
  });

  it('returns failed on a non-2xx response', async () => {
    const fetchImpl = vi.fn(async () => new Response('bad', { status: 422 }));
    expect(
      await sendEmail(
        { ENV: 'production', RESEND_API_KEY: 'k' },
        MSG,
        fetchImpl as unknown as typeof fetch,
        silent,
      ),
    ).toBe('failed');
  });

  it('returns unknown (never throws) when fetch rejects: the digest may be out (AECI-1197 review)', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network');
    });
    expect(
      await sendEmail(
        { ENV: 'production', RESEND_API_KEY: 'k' },
        MSG,
        fetchImpl as unknown as typeof fetch,
        silent,
      ),
    ).toBe('unknown');
  });
});

// ─── AECI-666: both Resend senders release their response body ───────────────
//
// An unread body holds its connection, and a Worker invocation may hold only a
// bounded number. Past that the runtime cancels the stalled responses into
// `fetch` promises that never settle — which is exactly the shape a digest cron
// sending a run of emails hits.

function trackedResponse(status: number, body = '{}'): { res: Response; drained: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { res: new Response(stream, { status }), drained: () => cancelled };
}

const settled = () => new Promise((r) => setTimeout(r, 0));

describe('Resend transports release the response body', () => {
  it('sendTransactionalEmail reads the 2xx body to the end, for the Resend id (AECI-1202)', async () => {
    const res = new Response('{"id":"re_1"}', { status: 200 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(res);

    await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'review-submitted',
    });

    expect(res.bodyUsed).toBe(true);
  });

  it('sendTransactionalEmail drains on a non-2xx (that branch does not read it)', async () => {
    const { res, drained } = trackedResponse(422, 'rejected');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(res);

    await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'review-submitted',
    });
    await settled();

    expect(drained()).toBe(true);
  });

  it('sendEmail reads the 2xx body to the end, for the Resend id (AECI-1202)', async () => {
    const res = new Response('{"id":"re_1"}', { status: 200 });
    const fetchImpl = vi.fn(async () => res);

    const out = await sendEmail(
      { ENV: 'production', RESEND_API_KEY: 'k' },
      MSG,
      fetchImpl as unknown as typeof fetch,
      silent,
    );

    expect(out).toBe('sent');
    expect(res.bodyUsed).toBe(true);
  });

  it('sendEmail still reads the error body on a non-2xx (drain must not steal it)', async () => {
    // The failure branch logs the upstream detail, so this sender drains on the
    // SUCCESS path only — an unconditional cancel would throw that detail away.
    const error = vi.fn();
    const fetchImpl = vi.fn(async () => new Response('domain not verified', { status: 403 }));

    const out = await sendEmail(
      { ENV: 'production', RESEND_API_KEY: 'k' },
      MSG,
      fetchImpl as unknown as typeof fetch,
      {
        warn: vi.fn(),
        error,
      },
    );

    expect(out).toBe('failed');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('domain not verified'));
  });
});

describe('parseRecipients', () => {
  it('splits on commas/semicolons/whitespace and trims', () => {
    expect(parseRecipients('a@x.com, b@x.com;c@x.com\n d@x.com')).toEqual([
      'a@x.com',
      'b@x.com',
      'c@x.com',
      'd@x.com',
    ]);
  });

  it('returns [] for undefined/empty', () => {
    expect(parseRecipients(undefined)).toEqual([]);
    expect(parseRecipients('   ')).toEqual([]);
  });
});

// ─── Attestation digests (§7.2 — AECI-302, digest since AECI-1204) ────────────

describe('attestation digest templates (AECI-1204)', () => {
  const SITE = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
  const finding = (over: Partial<AttestationDigestFinding> = {}): AttestationDigestFinding => ({
    detector: 'silent-counterparty',
    dataObject: 'RFIs',
    product: 'Revit',
    counterpart: 'Procore',
    mechanismName: 'Procore Connector',
    pairSlugs: ['revit', 'procore'] as const,
    ...over,
  });
  const ALL_FOUR: AttestationDigestFinding[] = [
    finding({ detector: 'open-conflict' }),
    finding({ detector: 'claim-denied' }),
    finding({ detector: 'silent-counterparty' }),
    finding({ detector: 'stale-version' }),
  ];
  const digest = (over: Partial<Parameters<typeof sendAttestationDigestEmail>[1]> = {}) => ({
    to: 'seat@vendor.test',
    vendorId: 'v-1',
    vendorName: 'Acme',
    findings: ALL_FOUR,
    muteToken: 'tok-1',
    dedupeKey: 'attestation-digest:v-1:p-1:2026-10-01',
    ...over,
  });

  it('sends one digest listing every finding, under attestation-digest', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    expect(await sendAttestationDigestEmail(fakeContext(SITE), digest())).toBe('sent');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sendTags()).toEqual([['outcome:sent', 'template:attestation-digest']]);

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('4 integration records for Acme need a look');
    const text = String(body.text);
    // Each detector keeps the substance of its retired per-finding template.
    expect(text).toContain('reported by one company only');
    expect(text).toContain('rather than picking a side');
    expect(text).toContain('withdraw it');
    // AECI-1263: vendors cannot add product versions, so the ask must not offer it.
    expect(text).not.toContain('product versions');
    expect(text).toContain('stays listed as unverified');
    // The canonical pair URL: the alphabetically-first slug is the context.
    expect(text).toContain('https://www.aecintegrations.com/products/procore/integrations/revit');
    expect(text).toContain('Open your vendor portal: https://www.aecintegrations.com/vendor');
    // The house shell.
    expect(String(body.html)).toContain(EMAIL_LOGO_URL);
  });

  it('carries an RFC 8058 one-click mute and a footer link to the confirm page', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendAttestationDigestEmail(fakeContext(SITE), digest());

    const body = lastBody(fetchSpy);
    expect(body.headers).toEqual({
      'List-Unsubscribe':
        '<https://www.aecintegrations.com/api/notifications/nudges/mute?token=tok-1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(String(body.text)).toContain(
      'Mute the daily reminder email: https://www.aecintegrations.com/notifications/mute?token=tok-1',
    );
    expect(String(body.html)).toContain(
      'href="https://www.aecintegrations.com/notifications/mute?token=tok-1"',
    );
    // An unsubscribable send never blind-copies: the operator would get the opt-out.
    expect(body.bcc).toBeUndefined();
    // The mute covers nudges only, and the footer says so.
    expect(String(body.text)).toContain(
      'Seat invites, claim decisions and plan notices still arrive',
    );
  });

  it('omits every link and the mute headers when PUBLIC_SITE_URL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendAttestationDigestEmail(fakeContext(), digest());

    const body = lastBody(fetchSpy);
    expect(String(body.text)).not.toContain('http');
    expect(String(body.text)).not.toContain('undefined');
    expect(body.headers).toBeUndefined();
  });

  it('lists at most DIGEST_LIST_LIMIT findings and counts the rest', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const many = Array.from({ length: DIGEST_LIST_LIMIT + 3 }, (_, i) =>
      finding({ dataObject: `Object ${i}` }),
    );

    await sendAttestationDigestEmail(fakeContext(SITE), digest({ findings: many }));

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain(`Object ${DIGEST_LIST_LIMIT - 1}`);
    expect(text).not.toContain(`Object ${DIGEST_LIST_LIMIT}`);
    expect(text).toContain('And 3 more records. Your vendor portal lists every one.');
  });

  it('uses the finding as the subject when there is only one', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendAttestationDigestEmail(fakeContext(), digest({ findings: [finding()] }));
    expect(lastBody(fetchSpy).subject).toBe('Procore confirmed RFIs with Revit');
  });

  it('drops the mechanism clause when the row has no mechanism name', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendAttestationDigestEmail(
      fakeContext(),
      digest({ findings: [finding({ mechanismName: null })] }),
    );
    expect(String(lastBody(fetchSpy).text)).not.toContain('through');
  });

  it('never implies attesting affects ranking or placement', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendAttestationDigestEmail(fakeContext(SITE), digest());
    const text = String(lastBody(fetchSpy).text).toLowerCase();
    expect(text).not.toContain('ranking');
    expect(text).not.toContain('placement');
    expect(text).not.toContain('search results');
  });

  it('renders the ops digest on the house shell, one section per finding', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    expect(
      await sendAttestationOpsDigestEmail(fakeContext(SITE), {
        to: 'ops@aecintegrations.com',
        dedupeKey: 'attestation-ops-digest:2026-10-01:abc',
        findings: [
          {
            detector: 'claim-denied',
            dataObject: 'RFIs',
            productA: 'Revit',
            productB: 'Procore',
            mechanismName: null,
            claimId: 'claim-1',
            integrationId: 'intg-1',
            pairSlugs: ['revit', 'procore'],
          },
          {
            detector: 'open-conflict',
            dataObject: 'Submittals',
            productA: 'Revit',
            productB: 'Procore',
            mechanismName: 'Bridge',
            claimId: 'claim-2',
            integrationId: 'intg-2',
            pairSlugs: ['revit', 'procore'],
          },
        ],
      }),
    ).toBe('sent');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sendTags()).toEqual([['outcome:sent', 'template:attestation-ops-digest']]);

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] Attestation findings: 1 denied, 1 in conflict');
    const text = String(body.text);
    expect(text).toContain('Vendor denied a claim: RFIs (Revit / Procore)');
    expect(text).toContain('Unresolved vendor conflict: Submittals (Revit / Procore)');
    expect(text).toContain('Claim: claim-1');
    expect(text).toContain('Mechanism: (unnamed)');
    const html = String(body.html);
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).not.toContain('border="1"');
  });

  it('skips the digest when the transport is unconfigured', async () => {
    const c = fakeContext({ RESEND_API_KEY: undefined });
    expect(await sendAttestationDigestEmail(c, digest())).toBe('skipped');
  });
});

// ─── Entitlement term-expiry warnings (§7.2 — AECI-613) ───────────────────────

describe('renewal-cancelled', () => {
  const SUBJECT = {
    to: 'owner@vendor.test',
    vendorName: 'Autodesk',
    vendorSlug: 'autodesk',
    endDay: '2027-11-04',
    licenseCount: 2,
    interval: 'year' as const,
  };

  it('names the end date and says no further charge will be made', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const c = fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' });

    expect(await sendRenewalCancelledEmail(c, SUBJECT)).toBe('sent');

    const body = lastBody(fetchSpy);
    expect(String(body.subject)).toContain('November 4, 2027');
    const text = String(body.text);
    expect(text).toContain("Autodesk's annual billing for 2 Managed subscriptions");
    expect(text).toContain('It runs until November 4, 2027. We will not charge you again.');
    expect(text).toContain('/vendor/autodesk/billing');
  });

  it('does not promise no charge while an unpaid invoice can still be retried', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendRenewalCancelledEmail(fakeContext(), { ...SUBJECT, pastDue: true });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Stripe may still retry the invoice that is unpaid today.');
    expect(text).not.toContain('It runs until November 4, 2027. We will not charge you again.');
  });

  it('says monthly for a monthly cancel', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendRenewalCancelledEmail(fakeContext(), {
      ...SUBJECT,
      licenseCount: 1,
      interval: 'month',
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain("Autodesk's monthly billing for 1 Managed subscription");
    expect(text).toContain('the products on this subscription');
  });
});

describe('entitlement expiry templates', () => {
  const SUBJECT = {
    to: 'ops@vendor.test',
    vendorName: 'Autodesk',
    periodEndDay: '2026-09-18',
    daysRemaining: 30,
    licenseCount: 2,
    productNames: ['BIM 360', 'Revit'],
    sources: ['invoice'],
    renewingLicenseCount: 0,
    termsChange: false,
  };

  it('sends the vendor renewal prompt under its own template id', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const c = fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' });

    expect(await sendEntitlementExpiringEmail(c, SUBJECT)).toBe('sent');
    expect(sendTags()).toEqual([['outcome:sent', 'template:entitlement-expiring']]);

    const body = lastBody(fetchSpy);
    expect(body.to).toBe('ops@vendor.test');
    expect(body.subject).toBe('Your Autodesk plan runs until September 18, 2026');
    expect(String(body.text)).toContain(
      'Your Autodesk plan on AEC Integrations runs until September 18, 2026.',
    );
    expect(String(body.text)).toContain('See your plan: https://www.aecintegrations.com/vendor');
    // House layout: logo, Forest button, no legacy sign-off.
    const html = String(body.html);
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).toContain('v:roundrect');
    expect(`${String(body.text)}${html}`).not.toContain('The AEC Integrations team');
    expect(`${String(body.text)}${html}`).not.toContain('—');
  });

  it('sends replies to SUPPORT_EMAIL, because the ask is "reply to this email" (AECI-1325)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(
      fakeContext({ SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      SUBJECT,
    );

    const body = lastBody(fetchSpy);
    expect(body.reply_to).toBe('support@aecintegrations.com');
    expect(String(body.text)).toContain('reply to this email');
  });

  it('states the list price and the license count with the products (AECI-1406, step 8)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), { ...SUBJECT, sources: ['complimentary'] });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Managed is $25 a month or $250 a year per product.');
    expect(text).toContain('It covers 2 Managed subscriptions, on BIM 360 and Revit.');
  });

  it.each([
    ['an invoice term', ['invoice']],
    ['a mixed term with one invoice license', ['complimentary', 'invoice']],
  ])('leaves the list price out of %s (ruling B, 2026-10-19)', async (_label, sources) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), { ...SUBJECT, sources });

    const body = lastBody(fetchSpy);
    const all = `${String(body.text)}${String(body.html)}`;
    expect(all).not.toContain('Managed is $25');
    expect(String(body.text)).toContain(
      'To continue past that date, or if the dates look wrong, reply to this email.',
    );
  });

  it.each([
    [1, ['Revit'], 'It covers 1 Managed subscription, on Revit.'],
    [3, ['Revit'], 'It covers 3 Managed subscriptions. 1 is on products: Revit.'],
    [
      3,
      ['BIM 360', 'Revit'],
      'It covers 3 Managed subscriptions. 2 are on products: BIM 360 and Revit.',
    ],
    [2, [], 'It covers 2 Managed subscriptions. None is on a product yet.'],
    [1, [], 'It covers 1 Managed subscription. It is not on a product yet.'],
  ])('names %s licenses on %j', async (licenseCount, productNames, line) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), {
      ...SUBJECT,
      licenseCount,
      productNames,
    });

    expect(String(lastBody(fetchSpy).text)).toContain(line);
  });

  it('offers renewal first, then says what a vendor that does not renew keeps (AECI-1325)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' }),
      SUBJECT,
    );

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('To continue past that date');
    expect(text).toContain(
      'On September 18, 2026 the subscriptions end unless renewed, and the products move to the Free plan.',
    );
    expect(text).toContain("You keep your seats and everything you've entered.");
    // A link to the plans page, not a feature list that would drift.
    expect(text).toContain(
      'See what the Free plan includes: https://www.aecintegrations.com/docs/vendors/plans',
    );
    // The renewal offer comes before what happens without one.
    expect(text.indexOf('To continue past that date')).toBeLessThan(text.indexOf('unless renewed'));
    // Nothing that reads as a threat or a countdown to removal.
    expect(text.toLowerCase()).not.toContain('will be removed');
    expect(text.toLowerCase()).not.toContain('will expire');
  });

  it('says how to reduce on a term that does not renew: Release license, or a reply (decision 11)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), SUBJECT);

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain(
      'an owner on your team can choose Release subscription on the Billing tab of the vendor portal',
    );
    expect(text).toContain('Or reply to this email to reduce your subscriptions.');
    // An invoice term has no Stripe subscription, so no portal route to opt out.
    expect(text).not.toContain('Manage billing in Stripe');
    expect(text).not.toContain('opt out');
  });

  it.each([[['stripe']], [['complimentary', 'stripe']]])(
    'names the Stripe portal first, then a reply, to opt out of a card renewal (AECI-1516): %j',
    async (sources) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

      await sendEntitlementExpiringEmail(fakeContext(), {
        ...SUBJECT,
        sources,
        renewingLicenseCount: 1,
      });

      const text = String(lastBody(fetchSpy).text);
      expect(text).toContain('choose Release subscription on the Billing tab of the vendor portal');
      expect(text).toContain(
        'To opt out of the card renewal, an owner can cancel it from Manage billing in Stripe on the Billing tab, or reply to this email.',
      );
      expect(text).toContain('To reduce your subscriptions, reply to this email.');
    },
  );

  it('says a Stripe term renews, not ends', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), {
      ...SUBJECT,
      sources: ['stripe'],
      renewingLicenseCount: 2,
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('On September 18, 2026 the subscriptions renew for another year.');
    // AECI-1596: the date, the amount and the cancel method.
    expect(text).toContain('The charge is $500 (2 subscriptions at $250 each), plus any tax.');
    expect(text).toContain('cancel it from Manage billing in Stripe');
    expect(text).not.toContain('unless renewed');
    expect(text).not.toContain('To continue past that date');
  });

  it('states one license at the unit price', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), {
      ...SUBJECT,
      licenseCount: 1,
      sources: ['stripe'],
      renewingLicenseCount: 1,
    });

    expect(String(lastBody(fetchSpy).text)).toContain('The charge is $250, plus any tax.');
  });

  it('never tells a vendor who cancelled that the term renews (AECI-1596)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), {
      ...SUBJECT,
      sources: ['stripe'],
      renewingLicenseCount: 0,
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('the subscriptions end, as you asked, and we will not charge you again');
    expect(text).not.toContain('renew for another year');
    expect(text).not.toContain('The charge is');
    expect(text).not.toContain('To opt out');
  });

  it('keeps the card charge when ruling B drops the list price line', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), {
      ...SUBJECT,
      licenseCount: 3,
      sources: ['invoice', 'stripe'],
      renewingLicenseCount: 2,
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).not.toContain('Managed is $25 a month');
    expect(text).toContain('The charge is $500 (2 subscriptions at $250 each), plus any tax.');
  });

  it('says which licenses renew and which end on a mixed term', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), {
      ...SUBJECT,
      sources: ['complimentary', 'stripe'],
      renewingLicenseCount: 1,
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('the subscription paid by card renews for another year');
    expect(text).toContain('The charge is $250, plus any tax.');
    expect(text).toContain('The others end unless renewed');
  });

  it('announces a new Managed Plan Agreement version with a link (decision 9)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' }),
      { ...SUBJECT, termsChange: true },
    );

    const body = lastBody(fetchSpy);
    const text = String(body.text);
    expect(text).toContain(
      'A new version of the Managed Plan Agreement applies from September 18, 2026.',
    );
    expect(text).toContain('https://www.aecintegrations.com/legal/managed-plan-agreement');
    expect(String(body.html)).toContain('Read the agreement');
  });

  it('carries no agreement notice when the terms did not change', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' }),
      SUBJECT,
    );

    const text = String(lastBody(fetchSpy).text);
    expect(text).not.toContain('Managed Plan Agreement');
    expect(text).not.toContain('/legal/');
  });

  it.each([30, 1, 0, -1, -5])('never prints a day count (%s days left)', async (days) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), { ...SUBJECT, daysRemaining: days });

    const body = lastBody(fetchSpy);
    for (const field of [String(body.subject), String(body.text)]) {
      expect(field).not.toMatch(/in \d+ days|\d+ days ago|tomorrow|today|yesterday/);
      // One name for one thing: "plan", never "vendor access term".
      expect(field).not.toContain('access term');
      // The date reads as US English, not a database value.
      expect(field).not.toContain('2026-09-18');
    }
  });

  it('reads as past tense once the term is behind us, and names the fallback', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), { ...SUBJECT, daysRemaining: -5 });

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your Autodesk plan was due to end September 18, 2026');
    const text = String(body.text);
    expect(text).toContain('was due to end on September 18, 2026.');
    expect(text).toContain('Products without a renewed subscription move to the Free plan.');
    expect(text).toContain('To continue on Managed, or if the dates look wrong, reply');
    // The lapse ends it, so the copy promises no grace period.
    expect(text).not.toContain('stays active');
    // Releasing at the date is too late once the date has passed.
    expect(text).not.toContain('Release subscription');
  });

  it('reads cleanly when the vendor name is blank', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), { ...SUBJECT, vendorName: '  ' });

    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your plan runs until September 18, 2026');
    expect(String(body.text)).toContain('Your plan on AEC Integrations runs until');
  });

  it('never implies account access verifies quality or affects ranking', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' }),
      SUBJECT,
    );

    const text = String(lastBody(fetchSpy).text);
    // It says the opposite, explicitly. This matches the claim-approved email.
    expect(text).toContain("doesn't affect search ranking or placement");
    expect(text).toContain('does not verify product quality or integration accuracy');
  });

  it('omits the dashboard link entirely when PUBLIC_SITE_URL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), { ...SUBJECT, termsChange: true });

    const text = String(lastBody(fetchSpy).text);
    expect(text).not.toContain('http');
    expect(text).not.toContain('undefined');
  });

  it('states the list price but keeps the arrangement admin-side', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringEmail(fakeContext(), SUBJECT);

    const text = String(lastBody(fetchSpy).text).toLowerCase();
    for (const word of ['invoice', 'payer', 'amount', 'purchase order', 'po-']) {
      expect(text).not.toContain(word);
    }
  });

  const ADMIN_SUBJECT = {
    to: 'ops@aecintegrations.com',
    vendorName: 'Autodesk',
    vendorSlug: 'autodesk',
    periodEndDay: '2026-09-18',
    daysRemaining: 30,
    licenseCount: 3,
    source: 'invoice',
    reference: 'PO-4471',
    vendorNotice: 'sent' as const,
  };

  it('renders the admin copy in the operator format, carrying the arrangement', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    expect(await sendEntitlementExpiringAdminEmail(fakeContext(), ADMIN_SUBJECT)).toBe('sent');
    expect(sendTags()).toEqual([['outcome:sent', 'template:entitlement-expiring-admin']]);

    const body = lastBody(fetchSpy);
    expect(String(body.subject)).toContain('[AECi]');
    expect(String(body.text)).toContain('Vendor: Autodesk (autodesk)');
    expect(String(body.text)).toContain('Term ends: 2026-09-18 (in 30 days)');
    expect(String(body.text)).toContain('Subscriptions: 3');
    expect(String(body.text)).toContain('Source: invoice');
    expect(String(body.text)).toContain('Reference: PO-4471');
    // AECI-1406: the lapse (AECI-1404) ends a term on its date, so the operator is
    // told what happens then, and the old "never lapses" line is gone.
    expect(String(body.text)).toContain('On that date the subscriptions lapse');
    expect(String(body.text)).not.toContain('never lapses');
    // The entitlement control lives on the admin vendor page, not the claim queue
    // (STAGE_2_PAID_TIERS_SPEC.md §5.1, AECI-1108).
    expect(String(body.text)).toContain('/admin/vendors');
    expect(String(body.text)).not.toContain('/admin/claims');
    // House layout, not the legacy bordered grid.
    expect(String(body.html)).toContain(EMAIL_LOGO_URL);
    expect(String(body.html)).not.toContain('border="1"');
    expect(`${String(body.text)}${String(body.html)}`).not.toContain('\u2014');
  });

  it('names the vendor half\u2019s outcome so delivery is never assumed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringAdminEmail(fakeContext(), {
      ...ADMIN_SUBJECT,
      vendorNotice: 'skipped',
    });

    expect(String(lastBody(fetchSpy).text)).toContain('Vendor notice: skipped');
  });

  it('labels an unrecorded arrangement rather than rendering undefined', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendEntitlementExpiringAdminEmail(fakeContext(), {
      ...ADMIN_SUBJECT,
      source: null,
      reference: null,
    });

    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Source: (none recorded)');
    expect(text).toContain('Reference: (none recorded)');
    expect(text).not.toContain('undefined');
  });

  it('skips both halves when the transport is unconfigured', async () => {
    const c = fakeContext({ RESEND_API_KEY: undefined });
    expect(await sendEntitlementExpiringEmail(c, SUBJECT)).toBe('skipped');
    expect(await sendEntitlementExpiringAdminEmail(c, ADMIN_SUBJECT)).toBe('skipped');
  });
});

describe('sendTransactionalEmail reply-to', () => {
  it('passes replyTo to Resend as reply_to', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext(), {
      to: 'ops@aecintegrations.com',
      subject: 'Hi',
      text: 'Body',
      template: 'listing-request-alert',
      replyTo: 'buyer@example.com',
    });
    expect(lastBody(fetchSpy).reply_to).toBe('buyer@example.com');
  });

  it('sends no reply_to when none is given', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext(), {
      to: 'r@example.com',
      subject: 'Hi',
      text: 'Body',
      template: 'review-submitted',
    });
    expect(lastBody(fetchSpy)).not.toHaveProperty('reply_to');
  });
});

describe('sendLandingFeedbackNotification', () => {
  const FEEDBACK = {
    email: null,
    features: null,
    tools: 'Howell Opportunity Radar, https://radar.example.com/?utm_source=aec_integrations',
    subscribed: false,
    city: 'Willow Springs',
    region: 'Missouri',
    country: 'US',
    referrer: 'https://www.aecintegrations.com/products',
  };

  it('renders on the house layout with the feedback inbox as its CTA', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendLandingFeedbackNotification(
      fakeContext({
        SUPPORT_EMAIL: 'ops@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
      }),
      FEEDBACK,
    );

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('ops@aecintegrations.com');
    expect(body.subject).toBe('[AECi] New feedback submitted');

    const html = String(body.html);
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).not.toContain('border="1"');
    expect(html).toContain('https://www.aecintegrations.com/admin/audience');
    // AECI-2412: the referrer is visitor-sent, so it shows as text and never links.
    expect(html).toContain('https://www.aecintegrations.com/products');
    expect(html).not.toContain('href="https://www.aecintegrations.com/products"');
    // Free text that merely mentions a URL is escaped, never half-linked.
    expect(html).not.toContain('href="https://radar.example.com');
    expect(html).toContain('New feedback from an anonymous visitor.');

    const text = String(body.text);
    expect(text).toContain('From: (anonymous)');
    expect(text).toContain('Features requested: (none)');
    expect(text).toContain('Subscribed: no');
    expect(text).toContain('Location: Willow Springs, Missouri, US');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:landing-feedback']);
  });

  it('never links an answer that is only a URL (AECI-2412)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLandingFeedbackNotification(
      fakeContext({ SUPPORT_EMAIL: 'ops@aecintegrations.com', PUBLIC_SITE_URL: undefined }),
      {
        ...FEEDBACK,
        email: 'https://phish.example.test',
        features: 'https://phish.example.test/login',
        tools: 'https://phish.example.test/tools',
        referrer: 'https://phish.example.test/ref',
      },
    );
    const html = String(lastBody(fetchSpy).html);
    expect(html).toContain('https://phish.example.test/login');
    expect(html).not.toContain('href="https://phish.example.test');
  });

  it('drops the button when PUBLIC_SITE_URL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLandingFeedbackNotification(
      fakeContext({ SUPPORT_EMAIL: 'ops@aecintegrations.com', PUBLIC_SITE_URL: undefined }),
      FEEDBACK,
    );
    expect(String(lastBody(fetchSpy).html)).not.toContain('/admin/audience');
  });

  it('skips when SUPPORT_EMAIL is unset', async () => {
    expect(
      await sendLandingFeedbackNotification(fakeContext({ SUPPORT_EMAIL: undefined }), FEEDBACK),
    ).toBe('skipped');
  });
});

describe('sendLandingSignupNotification', () => {
  const SIGNUP = {
    email: 'sub@example.com',
    city: 'Jakarta',
    region: 'Jakarta',
    country: 'ID',
    asOrganization: 'Example ISP',
    utmSource: null,
    utmCampaign: null,
    referrer: 'https://www.aecintegrations.com/',
  };

  it('renders on the house layout with the audience panel as its CTA', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendLandingSignupNotification(
      fakeContext({
        SUPPORT_EMAIL: 'ops@aecintegrations.com',
        PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
      }),
      SIGNUP,
    );

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('ops@aecintegrations.com');
    expect(body.subject).toBe('[AECi] New mailing list signup');

    const html = String(body.html);
    // The house shell, not the legacy `border="1"` ops grid.
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).not.toContain('border="1"');
    expect(html).toContain('https://www.aecintegrations.com/admin/audience');
    // AECI-2412: the referrer is visitor-sent, so it shows as text and never links.
    expect(html).toContain('https://www.aecintegrations.com/');
    expect(html).not.toContain('href="https://www.aecintegrations.com/"');

    // The text part is the same `Key: value` block the ops formatter emitted.
    const text = String(body.text);
    expect(text).toContain('Email: sub@example.com');
    expect(text).toContain('Location: Jakarta, Jakarta, ID');
    expect(text).toContain('Source: direct');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:landing-signup']);
  });

  it('drops the button when PUBLIC_SITE_URL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLandingSignupNotification(
      fakeContext({ SUPPORT_EMAIL: 'ops@aecintegrations.com', PUBLIC_SITE_URL: undefined }),
      SIGNUP,
    );
    expect(String(lastBody(fetchSpy).html)).not.toContain('/admin/audience');
  });

  it('skips when SUPPORT_EMAIL is unset', async () => {
    expect(
      await sendLandingSignupNotification(fakeContext({ SUPPORT_EMAIL: undefined }), SIGNUP),
    ).toBe('skipped');
  });
});

// ─── AECI-1198: outside recipients get mail from production only ─────────────

describe('tier delivery policy (AECI-1198)', () => {
  const INPUT = {
    to: 'seat@vendor.example',
    subject: 'Hi',
    text: 'Body',
    template: 'claim-approved' as const,
  };

  it('suppresses an outside recipient on demo: no fetch, outcome + metric tag, hashed log', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const outcome = await sendTransactionalEmail(fakeContext({ ENV: 'demo' }), INPUT);

    expect(outcome).toBe('suppressed');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sendTags()).toEqual([['outcome:suppressed', 'template:claim-approved']]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [, fields] = warnSpy.mock.calls[0]! as [string, Record<string, string>];
    expect(fields).toMatchObject({ template: 'claim-approved', tier: 'demo' });
    expect(fields.recipientHash).toMatch(/^[0-9a-f]{64}$/);
    // The raw address never reaches the log.
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('vendor.example');
  });

  it('suppresses on every non-production tier but staging, and on a missing ENV', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const ENV of ['development', 'demo', undefined] as const) {
      expect(await sendTransactionalEmail(fakeContext({ ENV }), INPUT)).toBe('suppressed');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('suppresses a subdomain lookalike', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await sendTransactionalEmail(fakeContext({ ENV: 'demo' }), {
      ...INPUT,
      to: 'x@thewbsproject.com.evil.io',
    });
    expect(outcome).toBe('suppressed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still sends to an internal address on demo, with a [demo] subject', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendTransactionalEmail(fakeContext({ ENV: 'demo' }), {
      ...INPUT,
      to: 'Chris@TheWBSProject.com',
    });
    expect(outcome).toBe('sent');
    expect(lastBody(fetchSpy)).toMatchObject({
      to: 'Chris@TheWBSProject.com',
      subject: '[demo] Hi',
    });
    expect(sendTags()).toEqual([['outcome:sent', 'template:claim-approved']]);
  });

  it('leaves production unchanged: outside recipient sent, subject unprefixed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendTransactionalEmail(fakeContext({ ENV: 'production' }), INPUT);
    expect(outcome).toBe('sent');
    expect(lastBody(fetchSpy)).toMatchObject({ to: 'seat@vendor.example', subject: 'Hi' });
  });

  it('drops outside BCC addresses on demo and keeps internal ones', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(
      fakeContext({
        ENV: 'demo',
        EMAIL_BCC: 'support@aecintegrations.com, someone@gmail.com',
      }),
      { ...INPUT, to: 'chris@thewbsproject.com' },
    );
    expect(lastBody(fetchSpy).bcc).toEqual(['support@aecintegrations.com']);
  });

  it('omits bcc entirely on demo when every BCC address is outside', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext({ ENV: 'demo', EMAIL_BCC: 'someone@gmail.com' }), {
      ...INPUT,
      to: 'chris@thewbsproject.com',
    });
    expect(lastBody(fetchSpy)).not.toHaveProperty('bcc');
  });

  it('keeps an outside BCC on production', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(
      fakeContext({ ENV: 'production', EMAIL_BCC: 'someone@gmail.com' }),
      INPUT,
    );
    expect(lastBody(fetchSpy).bcc).toEqual(['someone@gmail.com']);
  });

  it('filters and prefixes the operator copy of an unsubscribable send', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendMailingListWelcomeEmail(
      fakeContext({
        ENV: 'demo',
        PUBLIC_SITE_URL: 'https://demo.aecintegrations.com',
        EMAIL_BCC: 'support@aecintegrations.com, someone@gmail.com',
      }),
      { to: 'sub@thewbsproject.com', token: 'tok-123' },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const copy = lastBody(fetchSpy);
    expect(copy.to).toEqual(['support@aecintegrations.com']);
    expect(String(copy.subject).startsWith('[demo] COPY: ')).toBe(true);
  });

  it('makes no operator copy when the recipient itself is suppressed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await sendMailingListWelcomeEmail(
      fakeContext({ ENV: 'demo', EMAIL_BCC: 'support@aecintegrations.com' }),
      { to: 'sub@example.com', token: 'tok-123' },
    );
    expect(outcome).toBe('suppressed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('staging redirect (2026-10-09, AECI-1103 rehearsal)', () => {
  const INPUT = {
    to: 'seat@vendor.example',
    subject: 'Hi',
    text: 'Body',
    template: 'claim-approved' as const,
  };

  it('delivers an outside recipient to the support inbox, named in the subject', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const outcome = await sendTransactionalEmail(fakeContext({ ENV: 'staging' }), INPUT);

    expect(outcome).toBe('sent');
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(lastBody(fetchSpy)).toMatchObject({
      to: 'support@aecintegrations.com',
      subject: '[staging → seat@vendor.example] Hi',
    });
    expect(sendTags()).toEqual([['outcome:sent', 'template:claim-approved']]);
    // Nothing is suppressed, and no log carries the raw address.
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('vendor.example');
  });

  it('redirects an internal recipient too, with the bare lowercased address', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendTransactionalEmail(fakeContext({ ENV: 'staging' }), {
      ...INPUT,
      to: 'Chris <Chris@TheWBSProject.com>',
    });
    expect(outcome).toBe('sent');
    expect(lastBody(fetchSpy)).toMatchObject({
      to: 'support@aecintegrations.com',
      subject: '[staging → chris@thewbsproject.com] Hi',
    });
  });

  it('never mails a smuggled second address: the envelope is the constant', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext({ ENV: 'staging' }), {
      ...INPUT,
      to: 'x@gmail.com,y@gmail.com',
    });
    expect(lastBody(fetchSpy).to).toBe('support@aecintegrations.com');
  });

  it('still refuses a production-only entry on staging, before any redirect', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await sendTransactionalEmail(fakeContext({ ENV: 'staging' }), {
      ...INPUT,
      template: 'stale-claim-ticket-alert',
      to: 'support@aecintegrations.com',
    });
    expect(outcome).toBe('suppressed');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls[0]![0]).toBe(
      'email: suppressed — this notification does not send on staging',
    );
  });

  it('sends no blind copy on staging, even with EMAIL_BCC set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(
      fakeContext({ ENV: 'staging', EMAIL_BCC: 'ops@aecintegrations.com' }),
      INPUT,
    );
    expect(lastBody(fetchSpy)).not.toHaveProperty('bcc');
  });

  it('keeps the recipient token and unsubscribe header, and redirects the operator copy', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendMailingListWelcomeEmail(
      fakeContext({
        ENV: 'staging',
        PUBLIC_SITE_URL: 'https://staging.aecintegrations.com',
        EMAIL_BCC: 'ops@aecintegrations.com',
      }),
      { to: 'sub@example.com', token: 'tok-123' },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const user = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body)) as {
      to: string;
      subject: string;
      headers: Record<string, string>;
    };
    expect(user.to).toBe('support@aecintegrations.com');
    expect(user.subject.startsWith('[staging → sub@example.com] ')).toBe(true);
    expect(user.headers['List-Unsubscribe']).toContain('tok-123');
    const copy = lastBody(fetchSpy);
    expect(copy.to).toEqual(['support@aecintegrations.com']);
    expect(String(copy.subject).startsWith('[staging → ops@aecintegrations.com] COPY: ')).toBe(
      true,
    );
  });

  it('leaves demo, development and a missing ENV on the allowlist', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const ENV of ['development', 'demo', undefined] as const) {
      expect(await sendTransactionalEmail(fakeContext({ ENV }), INPUT)).toBe('suppressed');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('sendEmail tier delivery policy (AECI-1198)', () => {
  const okFetch = () =>
    vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
  const bodyOf = (fetchImpl: ReturnType<typeof okFetch>) =>
    JSON.parse(fetchImpl.mock.calls[0]![1]!.body as string) as {
      to: string[];
      bcc?: string[];
      subject: string;
    };

  it('suppresses the data-quality digest on staging, internal recipients included (AECI-1220)', async () => {
    const fetchImpl = okFetch();
    const warn = vi.fn();
    const out = await sendEmail(
      {
        ENV: 'staging',
        RESEND_API_KEY: 'k',
        EMAIL_BCC: 'ops@aecintegrations.com',
      },
      { ...MSG, to: ['support@aecintegrations.com', 'a@x.com'] },
      fetchImpl as unknown as typeof fetch,
      { warn, error: () => {} },
    );
    expect(out).toBe('suppressed');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![0]).toBe(
      'email: suppressed — this notification does not send on staging',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('support@aecintegrations.com');
    // AECI-1199: the log names the digest's registry entry and its rule, not 'digest'.
    expect(warn.mock.calls[0]![1]).toMatchObject({
      template: 'digest-data-quality',
      envRule: 'production-and-demo',
      tier: 'staging',
    });
  });

  it('sends the data-quality digest to the support inbox on demo (AECI-1220)', async () => {
    const fetchImpl = okFetch();
    const out = await sendEmail(
      { ENV: 'demo', RESEND_API_KEY: 'k' },
      { ...MSG, to: ['support@aecintegrations.com'] },
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    expect(out).toBe('sent');
    expect(bodyOf(fetchImpl).subject).toBe('[demo] subj');
  });

  it('suppresses the analytics digest on demo: production only (AECI-1220)', async () => {
    const fetchImpl = okFetch();
    const out = await sendEmail(
      { ENV: 'demo', RESEND_API_KEY: 'k' },
      { ...MSG, notification: 'digest-analytics', to: ['support@aecintegrations.com'] },
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    expect(out).toBe('suppressed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends the analytics digest to the support inbox on production (AECI-1220)', async () => {
    const fetchImpl = okFetch();
    const out = await sendEmail(
      { ENV: 'production', RESEND_API_KEY: 'k' },
      { ...MSG, notification: 'digest-analytics', to: ['support@aecintegrations.com'] },
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    expect(out).toBe('sent');
    expect(bodyOf(fetchImpl).to).toEqual(['support@aecintegrations.com']);
  });

  it('returns suppressed with no fetch when every recipient is outside', async () => {
    const fetchImpl = okFetch();
    const out = await sendEmail(
      { ENV: 'demo', RESEND_API_KEY: 'k' },
      MSG,
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    expect(out).toBe('suppressed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('treats a missing ENV as non-production', async () => {
    const fetchImpl = okFetch();
    const out = await sendEmail(
      { RESEND_API_KEY: 'k' },
      MSG,
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    expect(out).toBe('suppressed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('leaves production unchanged', async () => {
    const fetchImpl = okFetch();
    await sendEmail(
      { ENV: 'production', RESEND_API_KEY: 'k' },
      MSG,
      fetchImpl as unknown as typeof fetch,
      silent,
    );
    const body = bodyOf(fetchImpl);
    expect(body.to).toEqual(['a@x.com', 'b@x.com']);
    expect(body.subject).toBe('subj');
  });
});

describe('protest and decline emails (AECI-1205)', () => {
  const SITE = {
    SUPPORT_EMAIL: 'support@aecintegrations.com',
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
  };
  const FACTS = {
    contestId: 'contest-9',
    integrationName: 'Revit for MicroStation',
    field: 'mechanism_kind',
    currentValue: 'native',
    proposedValue: 'plugin',
    pairSlugs: ['revit', 'microstation'] as const,
  };
  const OWNER_SEAT = {
    to: 'sam@bentley.com',
    vendorId: 'v-b',
    vendorSlug: 'bentley',
    vendorName: 'Bentley',
  };
  const DUE = '2026-09-03T14:30:00.000Z';

  it('formats a deadline with its time of day in UTC', () => {
    expect(formatDeadline(DUE)).toBe('Sep 3, 2026, 2:30 PM UTC');
    expect(formatDeadline('not a date')).toBe('not a date');
  });

  it('contest-protest-opened tells the owner what was protested and when the reply closes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendContestProtestOpenedEmail(fakeContext(SITE), {
      ...FACTS,
      ...OWNER_SEAT,
      submitterVendorName: 'Autodesk <Inc>',
      basis: 'declined',
      protestReason: 'The docs say plugin.',
      replyDueAt: DUE,
      dedupeKey: 'k1',
    });
    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('sam@bentley.com');
    expect(body.subject).toBe(
      'Reply by Sep 3, 2026, 2:30 PM UTC: review requested on Revit for MicroStation',
    );
    const text = String(body.text);
    expect(text).toContain('Field: how you get it');
    expect(text).toContain('the "how you get it" detail of Revit for MicroStation');
    expect(text).toContain('Reply under Change requests in Messages');
    expect(text).toContain('Value on record: native');
    expect(text).toContain('Proposed value: plugin');
    expect(text).toContain('Their reason: The docs say plugin.');
    expect(text).toContain('Reply by: Sep 3, 2026, 2:30 PM UTC');
    expect(text).toContain('Its view is advice');
    expect(text).toContain(
      'Reply in Messages: https://www.aecintegrations.com/vendor/bentley/messages',
    );
    expect(text).toContain(
      'Pair page: https://www.aecintegrations.com/products/microstation/integrations/revit',
    );
    expect(String(body.html)).toContain('Autodesk &lt;Inc&gt;');
    expect(String(body.html)).not.toContain('Autodesk <Inc>');
    expect(text).not.toContain('—');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:contest-protest-opened']);
  });

  it('contest-protest-opened names the silence basis', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendContestProtestOpenedEmail(fakeContext(SITE), {
      ...FACTS,
      ...OWNER_SEAT,
      submitterVendorName: 'Autodesk',
      basis: 'silence',
      protestReason: 'No answer.',
      replyDueAt: DUE,
      dedupeKey: 'k2',
    });
    expect(String(lastBody(fetchSpy).text)).toContain('Bentley did not answer within 30 days');
  });

  it('drops the button, not the email, when the vendor slug or site URL is missing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendContestProtestOpenedEmail(fakeContext(), {
      ...FACTS,
      ...OWNER_SEAT,
      submitterVendorName: 'Autodesk',
      basis: 'declined',
      protestReason: 'r',
      replyDueAt: DUE,
      dedupeKey: 'k3',
    });
    expect(String(lastBody(fetchSpy).text)).not.toContain('/vendor/');
  });

  it('contest-protest-reply-reminder says the owner has not replied and when the reply closes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendContestProtestReplyReminderEmail(fakeContext(SITE), {
      ...FACTS,
      ...OWNER_SEAT,
      submitterVendorName: 'Autodesk',
      replyDueAt: DUE,
      dedupeKey: 'k4',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe(
      'Reminder: reply by Sep 3, 2026, 2:30 PM UTC on Revit for MicroStation',
    );
    const text = String(body.text);
    expect(text).toContain('Bentley has not replied yet.');
    expect(text).toContain('You can reply once, until Sep 3, 2026, 2:30 PM UTC.');
    expect(text).toContain(
      'Reply in Messages: https://www.aecintegrations.com/vendor/bentley/messages',
    );
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:contest-protest-reply-reminder']);
  });

  it('protest-submitted-alert gives support the protest facts and the queue link', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendProtestSubmittedAlert(fakeContext(SITE), {
      ...FACTS,
      submitterVendorName: 'Autodesk',
      ownerVendorName: 'Bentley',
      basis: 'declined',
      protestReason: 'The docs say plugin.',
      evidenceCount: 2,
      replyDueAt: DUE,
      dedupeKey: 'k5',
    });
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('support@aecintegrations.com');
    expect(body.subject).toBe('[AECi] Protest: mechanism_kind on Revit for MicroStation');
    const text = String(body.text);
    for (const line of [
      'Field: mechanism_kind',
      'Current value: native',
      'Proposed value: plugin',
      'Filed by: Autodesk',
      'Owner: Bentley',
      'Basis: The owner declined the contest',
      'Reason given: The docs say plugin.',
      'Evidence links: 2',
      'Owner reply due: Sep 3, 2026, 2:30 PM UTC',
      'Contest id: contest-9',
      'Open the contest queue: https://www.aecintegrations.com/admin/contests',
    ]) {
      expect(text).toContain(line);
    }
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:protest-submitted-alert']);
  });

  it('protest-submitted-alert skips without SUPPORT_EMAIL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendProtestSubmittedAlert(fakeContext(), {
      ...FACTS,
      submitterVendorName: 'Autodesk',
      ownerVendorName: 'Bentley',
      basis: 'silence',
      protestReason: 'r',
      evidenceCount: 0,
      replyDueAt: DUE,
      dedupeKey: 'k6',
    });
    expect(outcome).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('contest-declined-protest-window tells the submitter the value stays and until when to protest', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendContestDeclinedProtestWindowEmail(fakeContext(SITE), {
      ...FACTS,
      to: 'dana@autodesk.com',
      vendorId: 'v-a',
      vendorSlug: 'autodesk',
      vendorName: 'Autodesk',
      ownerVendorName: 'Bentley',
      decisionNote: null,
      protestClosesAt: DUE,
      dedupeKey: 'k7',
    });
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('dana@autodesk.com');
    expect(body.subject).toBe('Bentley declined your change request on Revit for MicroStation');
    const text = String(body.text);
    expect(text).toContain('The value on record stays as it is.');
    expect(text).toContain(
      'you can ask AEC Integrations to review it until Sep 3, 2026, 2:30 PM UTC',
    );
    expect(text).toContain('Their note: none');
    expect(text).toContain('Review request closes: Sep 3, 2026, 2:30 PM UTC');
    expect(text).toContain(
      'Open Messages: https://www.aecintegrations.com/vendor/autodesk/messages',
    );
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:contest-declined-protest-window']);
  });
  describe('vendor-written values never render as links (AECI-1197 review)', () => {
    const EVIL = 'https://evil.example/login?next=/vendor';
    /** Every `<a href>` in the html part. */
    const hrefs = (html: string) => [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);

    it('contest-protest-opened: a URL-only reason, proposed value and current value stay text', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
      await sendContestProtestOpenedEmail(fakeContext(SITE), {
        ...FACTS,
        ...OWNER_SEAT,
        integrationName: EVIL,
        currentValue: EVIL,
        proposedValue: EVIL,
        submitterVendorName: 'Autodesk',
        basis: 'declined',
        protestReason: EVIL,
        replyDueAt: DUE,
        dedupeKey: 'k-evil-1',
      });
      const html = String(lastBody(fetchSpy).html);
      expect(hrefs(html)).not.toContain(EVIL.replace(/&/g, '&amp;'));
      expect(html).not.toContain('href="https://evil.example');
      expect(html).toContain('https://evil.example/login?next=/vendor');
      // The AECi-built pair page still links.
      expect(html).toContain(
        'href="https://www.aecintegrations.com/products/microstation/integrations/revit?utm_source=email&amp;utm_campaign=contest-protest-opened"',
      );
    });

    it('contest-protest-reply-reminder: a URL-only proposed value stays text', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
      await sendContestProtestReplyReminderEmail(fakeContext(SITE), {
        ...FACTS,
        ...OWNER_SEAT,
        proposedValue: EVIL,
        submitterVendorName: 'Autodesk',
        replyDueAt: DUE,
        dedupeKey: 'k-evil-2',
      });
      expect(String(lastBody(fetchSpy).html)).not.toContain('href="https://evil.example');
    });

    it('contest-declined-protest-window: a URL-only decline note stays text', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
      await sendContestDeclinedProtestWindowEmail(fakeContext(SITE), {
        ...FACTS,
        to: 'dana@autodesk.com',
        vendorId: 'v-a',
        vendorSlug: 'autodesk',
        vendorName: 'Autodesk',
        ownerVendorName: 'Bentley',
        decisionNote: EVIL,
        protestClosesAt: DUE,
        dedupeKey: 'k-evil-3',
      });
      const html = String(lastBody(fetchSpy).html);
      expect(html).not.toContain('href="https://evil.example');
      expect(html).toContain('https://evil.example/login?next=/vendor');
    });
  });
});

describe('claim owner routing emails (AECI-1368)', () => {
  const SITE = {
    SUPPORT_EMAIL: 'support@aecintegrations.com',
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
  };
  const FACTS = {
    requestId: 'req-1',
    vendorName: 'Acme',
    vendorSlug: 'acme',
    submitterEmail: 'casey@acme.com',
    submitterName: 'Casey Claimant',
    submitterTitle: 'Product manager',
    submitterLinkedinUrl: 'https://www.linkedin.com/in/casey',
    comments: 'I run the integrations team.',
    contextProductName: 'Acme Build',
    decideBy: '2026-10-22T14:30:00.000Z',
  };

  it('claim-owner-review asks the owner to decide, names the claimant and links Seats', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimOwnerReviewEmail(fakeContext(SITE), {
      ...FACTS,
      to: 'owner@acme.com',
      dedupeKey: 'claim-owner-review:req-1:p-1',
    });
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('owner@acme.com');
    expect(body.subject).toBe('Casey Claimant wants to join Acme on AEC Integrations');
    const text = String(body.text);
    expect(text).toContain('Casey Claimant asked to manage Acme on AEC Integrations.');
    expect(text).toContain('casey@acme.com');
    expect(text).toContain('If no owner decides by Oct 22, 2026, 2:30 PM UTC');
    expect(text).toContain('https://www.aecintegrations.com/vendor/acme/seats');
    // The claimant's LinkedIn URL is their own text: never a link.
    expect(String(body.html)).not.toContain('href="https://www.linkedin.com/in/casey');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:claim-owner-review']);
  });

  it('claim-owner-review collapses the typed name and company to one line in the subject', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimOwnerReviewEmail(fakeContext(SITE), {
      ...FACTS,
      submitterName: 'Casey\r\nBcc: victim@example.com',
      vendorName: `Acme\n${'x'.repeat(200)}`,
      to: 'owner@acme.com',
      dedupeKey: 'claim-owner-review:req-1:p-2',
    });
    const subject = String(lastBody(fetchSpy).subject);
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject.startsWith('Casey Bcc: victim@example.com wants to join Acme x')).toBe(true);
    // The company is capped at 80 characters, so the 200-character run never lands whole.
    expect(subject).not.toContain('x'.repeat(100));
    expect(subject.endsWith(' on AEC Integrations')).toBe(true);
  });

  it('claim-owner-review-reminder says no owner has decided, with the deadline and Seats (AECI-1513)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimOwnerReviewReminderEmail(fakeContext(SITE), {
      ...FACTS,
      to: 'owner@acme.com',
      dedupeKey: 'claim-owner-review-reminder:req-1:p-1',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe(
      'Reminder: decide by Oct 22, 2026, 2:30 PM UTC whether Casey Claimant joins Acme',
    );
    const text = String(body.text);
    expect(text).toContain('no owner has decided yet');
    expect(text).toContain('If no owner decides by Oct 22, 2026, 2:30 PM UTC');
    expect(text).toContain('https://www.aecintegrations.com/vendor/acme/seats');
    expect(String(body.html)).not.toContain('href="https://www.linkedin.com/in/casey');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:claim-owner-review-reminder']);
  });

  it('claim-owner-fallback-alert tells support which claims came back, with the queue link', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimOwnerFallbackAlert(fakeContext(SITE), {
      to: 'support@aecintegrations.com',
      rows: [
        {
          requestId: 'req-1',
          vendorName: 'Acme',
          submitterEmail: 'casey@acme.com',
          submitterName: 'Casey',
          createdAt: '2026-10-08T14:30:00.000Z',
          routedToOwnersAt: '2026-10-08T14:30:00.000Z',
          adminUrl: 'https://www.aecintegrations.com/admin/claims/req-1',
        },
      ],
      dedupeKey: 'claim-owner-fallback-alert:req-1',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('[AECi] 1 claim not decided by the owners in 7 days');
    const text = String(body.text);
    expect(text).toContain('It is now in the claim queue for AECi to review.');
    expect(text).toContain('casey@acme.com');
    expect(text).toContain('https://www.aecintegrations.com/admin/claims');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:claim-owner-fallback-alert']);
  });
});

describe('sendClaimReceivedEmail (AECI-1366)', () => {
  const SITE = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
  const claim = {
    kind: 'claim' as const,
    requestId: 'req-1',
    companyName: 'Acme Software',
    contextProductName: 'Acme Field',
    routedToOwnersAt: null,
  };

  it('tells the claimant what they claimed and what happens next, with no link that grants anything', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendClaimReceivedEmail(
      fakeContext({ ...SITE, SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { to: 'dana@acme.com', subject: claim },
    );

    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('dana@acme.com');
    expect(body.subject).toBe('We received your claim for Acme Software');
    expect(body.reply_to).toBe('support@aecintegrations.com');
    const text = String(body.text);
    expect(text).toContain('Thank you for claiming Acme Software on AEC Integrations.');
    expect(text).toContain('You submitted it from the Acme Field page.');
    expect(text).toContain('A member of our team reviews every claim');
    expect(text).toContain('If you did not make this request, you can ignore this email.');
    expect(text).toContain('https://www.aecintegrations.com/legal/vendor-terms');
    expect(text).toContain('https://www.aecintegrations.com/docs/vendors/claiming-your-listing');
    // No sign-in, portal or token link.
    expect(text).not.toContain('/auth/');
    expect(text).not.toMatch(/\/vendor(\?|\/|\s|$)/);
    expect(text).not.toContain('already maintains');
    for (const part of [body.subject, text, body.html]) expect(String(part)).not.toContain('—');
    for (const part of [body.subject, text]) expect(String(part)).not.toContain('!');
    expect(sendTags()).toEqual([['outcome:sent', 'template:claim-received']]);
  });

  it('routed variant: the team at the company confirms, an accept sends an invite, AECi steps in after 7 days', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimReceivedEmail(fakeContext(SITE), {
      to: 'dana@acme.com',
      subject: { ...claim, contextProductName: null, routedToOwnersAt: '2026-10-15T10:00:00.000Z' },
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain(
      'The team at Acme Software has been asked to confirm you. If they accept, you get an invitation email to join. If nobody answers within 7 days, we review your claim and write to you.',
    );
    expect(text).toContain('No account changes unless the claim is approved.');
    expect(text).not.toContain('member of our team approves');
    expect(text).not.toContain('You submitted it from');
    expect(text).not.toContain('with the decision');
    expect(text).not.toContain("'s team");
  });

  it('listing variant: echoes the typed name as plain text, never in the subject', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendClaimReceivedEmail(fakeContext(SITE), {
      to: 'pat@example.com',
      subject: { kind: 'listing', requestId: 'lr-1', listingName: 'https://evil.example' },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('We received your listing request');
    expect(String(body.text)).toContain('https://evil.example');
    expect(String(body.text)).toContain('We confirm that you work for the company');
    expect(String(body.text)).toContain(
      'We may add the product to the directory if it meets our listing conditions.',
    );
    expect(String(body.text)).toContain(
      'https://www.aecintegrations.com/docs/trust/listing-submissions',
    );
    expect(String(body.text)).not.toContain('we will add it to the directory');
    expect(String(body.html)).not.toContain('href="https://evil.example');
  });

  it('keys the send on the address hash and the UTC day, case-insensitively', async () => {
    const day = new Date('2026-10-15T23:59:00.000Z');
    const a = await claimReceivedDedupeKey('Dana@Acme.com', day);
    expect(a).toMatch(/^claim-received:[0-9a-f]{64}:2026-10-15$/);
    expect(a).not.toContain('acme');
    expect(await claimReceivedDedupeKey(' dana@acme.com ', day)).toBe(a);
    expect(
      await claimReceivedDedupeKey('dana@acme.com', new Date('2026-10-16T00:00:00Z')),
    ).not.toBe(a);
  });

  it('is suppressed outside production for an outside address', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendClaimReceivedEmail(fakeContext({ ENV: 'demo' }), {
      to: 'dana@acme.com',
      subject: claim,
    });
    expect(outcome).not.toBe('sent');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('claimRoutedAlertLine (AECI-1366)', () => {
  it('names the owners and the instant AECi steps in, 7 days after routing', () => {
    expect(claimRoutedAlertLine('Acme', '2026-10-15T14:30:00.000Z')).toBe(
      'Sent to the owners at Acme; AECi steps in on Oct 22, 2026, 2:30 PM UTC.',
    );
  });
});

describe('correction-decided (AECI-1948)', () => {
  const base = {
    to: 'sender@firm.example',
    requestId: 'req-1',
    listing: { name: 'Procore', path: '/products/procore' },
    sentAt: '2026-11-30T10:00:00.000Z',
    dedupeKey: 'correction-decided:req-1',
  };
  const site = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    SUPPORT_EMAIL: 'support@aecintegrations.com',
  };

  it('resolved: names the listing and date, carries the note, links the listing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendCorrectionReplyEmail(fakeContext(site), {
      ...base,
      reply: { kind: 'resolved', note: 'We updated the file formats.' },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('We reviewed your correction to Procore');
    expect(String(body.text)).toContain(
      'We reviewed your correction to Procore, sent on November 30, 2026, and closed it.',
    );
    expect(String(body.text)).toContain('Our note: We updated the file formats.');
    expect(String(body.text)).toContain('If you have a question, reply to this email.');
    expect(String(body.html)).toContain('View the listing');
    expect(String(body.text)).toContain('https://www.aecintegrations.com/products/procore');
    expect(body.reply_to).toBe('support@aecintegrations.com');
  });

  it('rejected: carries the reason, escaped', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendCorrectionReplyEmail(fakeContext(site), {
      ...base,
      listing: { name: 'Tool <b>', path: '/vendors/tool' },
      reply: { kind: 'rejected', note: 'The source says <nothing>.' },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('We did not change Tool <b> on AEC Integrations');
    expect(String(body.text)).toContain('and did not change the listing.');
    expect(String(body.text)).toContain('Our reason: The source says <nothing>.');
    expect(String(body.html)).toContain('The source says &lt;nothing&gt;.');
    expect(String(body.html)).not.toContain('<b>');
    expect(String(body.text)).toContain(
      'If you have a public source we have not seen, reply to this email.',
    );
  });

  it('omits the note line when there is no note', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendCorrectionReplyEmail(fakeContext(site), {
      ...base,
      reply: { kind: 'resolved', note: null },
    });
    expect(String(lastBody(fetchSpy).text)).not.toContain('Our note');
  });

  it('names no listing and has no button when the listing is gone', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendCorrectionReplyEmail(fakeContext(site), {
      ...base,
      listing: null,
      reply: { kind: 'rejected', note: null },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('We did not make your correction on AEC Integrations');
    expect(String(body.text)).toContain('We reviewed the correction you sent us');
    expect(String(body.html)).not.toContain('View the listing');
  });

  it('invites no reply and sets no reply-to without SUPPORT_EMAIL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendCorrectionReplyEmail(fakeContext({ PUBLIC_SITE_URL: site.PUBLIC_SITE_URL }), {
      ...base,
      reply: { kind: 'resolved', note: null },
    });
    const body = lastBody(fetchSpy);
    expect(body.reply_to).toBeUndefined();
    expect(String(body.text)).not.toContain('reply to this email');
  });

  it('uses no em dash in any variant', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    for (const kind of ['resolved', 'rejected'] as const) {
      await sendCorrectionReplyEmail(fakeContext(site), { ...base, reply: { kind, note: 'n' } });
      const body = lastBody(fetchSpy);
      expect(`${String(body.subject)}${String(body.text)}`).not.toContain('\u2014');
    }
  });
});

describe('product-request-decided (AECI-1377)', () => {
  const base = {
    to: 'seat@bentley.example',
    requestId: 'pr-1',
    requestName: 'FieldNotes',
    vendorSlug: 'bentley',
    contextProductSlug: 'microstation',
    dedupeKey: 'product-request-decided:pr-1',
  };
  const site = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };

  it('builds the deep link in the /vendor/{vendor}/products/{slug}/integrations form', () => {
    expect(
      vendorProductIntegrationsUrl(site as Env, 'bentley', 'microstation', 'field-notes'),
    ).toBe(
      'https://www.aecintegrations.com/vendor/bentley/products/microstation/integrations?create=open&counterpart=field-notes',
    );
    expect(vendorProductIntegrationsUrl({} as Env, 'a', 'b', 'c')).toBeNull();
  });

  it('added: says the product is listed and links to the integration form', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendProductRequestDecidedEmail(fakeContext(site), {
      ...base,
      decision: { outcome: 'added', productName: 'Field Notes', productSlug: 'field-notes' },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Field Notes is now listed on AEC Integrations');
    expect(String(body.text)).toContain('Field Notes is now listed. Add your integration.');
    expect(String(body.html)).toContain('Add the integration');
    expect(String(body.html)).toContain('counterpart=field-notes');
    expect(String(body.text)).toContain('/vendor/bentley/products/microstation/integrations');
  });

  it('already_listed: names the catalog product the request matched', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendProductRequestDecidedEmail(fakeContext(site), {
      ...base,
      decision: {
        outcome: 'already_listed',
        productName: 'Field Notes',
        productSlug: 'field-notes',
      },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('FieldNotes is already listed on AEC Integrations');
    expect(String(body.text)).toContain(
      'FieldNotes was already listed as Field Notes. Add your integration.',
    );
    expect(String(body.text)).toContain('counterpart=field-notes');
  });

  it('declined: carries the reason, escaped, and no button', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendProductRequestDecidedEmail(fakeContext(site), {
      ...base,
      requestName: 'Tool <b>',
      decision: { outcome: 'declined', reason: 'Not AEC <software>.' },
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('We will not add Tool <b> to AEC Integrations');
    expect(String(body.text)).toContain('We will not add Tool <b>.');
    expect(String(body.text)).toContain('Our reason: Not AEC <software>.');
    expect(String(body.html)).toContain('Not AEC &lt;software&gt;.');
    expect(String(body.html)).not.toContain('<b>');
    expect(String(body.html)).not.toContain('Add the integration');
  });

  it('drops the button when the vendor or its product is gone', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendProductRequestDecidedEmail(fakeContext(site), {
      ...base,
      contextProductSlug: null,
      decision: { outcome: 'added', productName: 'Field Notes', productSlug: 'field-notes' },
    });
    expect(String(lastBody(fetchSpy).html)).not.toContain('Add the integration');
  });

  it('uses no em dash in any variant', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    for (const decision of [
      { outcome: 'added', productName: 'A', productSlug: 'a' },
      { outcome: 'already_listed', productName: 'A', productSlug: 'a' },
      { outcome: 'declined', reason: 'R' },
    ] as const) {
      await sendProductRequestDecidedEmail(fakeContext(site), { ...base, decision });
      const body = lastBody(fetchSpy);
      expect(`${String(body.subject)}${String(body.text)}`).not.toContain('\u2014');
    }
  });
});

describe('licenses-granted (AECI-1370)', () => {
  const base = {
    to: 'seat@bentley.example',
    vendorName: 'Bentley',
    endsAt: '2027-06-30T00:00:00.000Z',
    dedupeKey: 'licenses-granted:g-1:hash',
  };
  const env = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    SUPPORT_EMAIL: 'support@aecintegrations.com',
  };

  it('complimentary: the count, the end date, nothing to pay, and help to assign', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicensesGrantedEmail(fakeContext(env), {
      ...base,
      count: 3,
      source: 'complimentary',
      reference: null,
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('You have 3 Managed subscriptions until June 30, 2027');
    const text = String(body.text);
    expect(text).toContain(
      'Bentley has 3 Managed subscriptions on AEC Integrations until June 30, 2027.',
    );
    expect(text).toContain(
      'They are complimentary. There is nothing to pay and no card is needed.',
    );
    expect(text).toContain('None is on a product yet.');
    // E5 shipped the Billing tab, so owners assign there and the reply is the fallback.
    expect(text).toContain(
      'An owner on your team can put them on products from Billing in the vendor portal.',
    );
    expect(text).toContain('we will help');
    expect(text).toContain('Open the vendor portal: https://www.aecintegrations.com/vendor');
    const html = String(body.html);
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html).toContain('v:roundrect');
    expect(`${text}${html}`).not.toContain('The AEC Integrations team');
    expect(`${text}${html}`).not.toContain('\u2014');
    expect(text).not.toContain('invoice');
    expect(body.reply_to).toBe('support@aecintegrations.com');
  });

  it('invoice: names the reference, and one license reads in the singular', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicensesGrantedEmail(fakeContext(env), {
      ...base,
      count: 1,
      source: 'invoice',
      reference: 'PO <77>',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('You have 1 Managed subscription until June 30, 2027');
    expect(String(body.text)).toContain('It is covered by your invoice PO <77>.');
    expect(String(body.text)).toContain('It is not on a product yet.');
    expect(String(body.text)).not.toContain('complimentary');
    expect(String(body.html)).toContain('PO &lt;77&gt;');
    expect(String(body.html)).not.toContain('<77>');
  });

  it('carries its dedupe key on the ledger, so a second send with it is a duplicate', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicensesGrantedEmail(fakeContext(env), {
      ...base,
      count: 2,
      source: 'complimentary',
      reference: null,
    });
    const headers = (fetchSpy.mock.calls.at(-1)?.[1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers['Idempotency-Key']).toContain('licenses-granted:g-1:hash');
  });
});

describe('licenses-granted from Stripe, and payment-failed (AECI-1500)', () => {
  const env = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    SUPPORT_EMAIL: 'support@aecintegrations.com',
  };
  const base = { to: 'seat@bentley.example', vendorName: 'Bentley', reference: null };

  it('annual: names the subscription and its renewal date', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicensesGrantedEmail(fakeContext(env), {
      ...base,
      count: 2,
      source: 'stripe',
      endsAt: '2027-06-30T00:00:00.000Z',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('You have 2 Managed subscriptions until June 30, 2027');
    const text = String(body.text);
    expect(text).toContain('They are paid through your billing, which renews on June 30, 2027.');
    expect(text).toContain('If your billing ends, the subscriptions end');
    expect(text).not.toContain('invoice');
    expect(text).not.toContain('\u2014');
  });

  it('monthly: no end date, and says it renews monthly', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicensesGrantedEmail(fakeContext(env), {
      ...base,
      count: 1,
      source: 'stripe',
      endsAt: null,
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('You have 1 Managed subscription');
    const text = String(body.text);
    expect(text).toContain(
      'Bentley has 1 Managed subscription on AEC Integrations. It renews monthly.',
    );
    expect(text).toContain('It is paid through your monthly billing.');
    expect(text).not.toContain('until');
  });

  it('payment-failed: nothing changes yet, how to fix it, Billing is the button', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendPaymentFailedEmail(fakeContext(env), {
      to: 'billing@bentley.example',
      vendorName: 'Bentley',
      vendorSlug: 'bentley',
      dedupeKey: 'payment-failed:in_1:hash',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Your Managed plan payment did not go through');
    const text = String(body.text);
    expect(text).toContain("Bentley's latest payment");
    expect(text).toContain('Nothing has changed yet.');
    expect(text).toContain(
      'If you want to keep the subscriptions, you will need to update the card.',
    );
    expect(text).toContain('Open Billing: https://www.aecintegrations.com/vendor/bentley/billing');
    expect(`${text}${String(body.html)}`).not.toContain('\u2014');
    expect(body.reply_to).toBe('support@aecintegrations.com');
  });
});

describe('vendor-suspended (AECI-1623)', () => {
  const env = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    SUPPORT_EMAIL: 'support@aecintegrations.com',
  };
  const base = {
    to: 'owner@bentley.example',
    vendorName: 'Bentley',
    rule: 'Truthfulness, Vendor Terms',
    evidence: 'The price edit of 2026-11-01 <b>misstates</b> the plan.',
    windowEndsAt: '2026-08-13T05:00:00.000Z',
  };

  it('stage 1 names the rule, the evidence, the window and how to cancel', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSuspendedEmail(fakeContext(env), { ...base, stage: 1 });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('The Bentley account on AEC Integrations is suspended');
    const text = String(body.text);
    expect(text).toContain('The rule: Truthfulness, Vendor Terms');
    expect(text).toContain('misstates');
    expect(text).toContain('7 business days, through August 12, 2026');
    expect(text).toContain('Monday to Friday, excluding US federal holidays');
    expect(text).toContain('Your listing stays public.');
    expect(text).toContain('Reply to this email to ask us to');
    expect(text).toContain('Manage billing in Stripe');
    expect(String(body.html)).not.toContain('<b>misstates');
    expect(`${text}${String(body.html)}`).not.toContain('\u2014');
    expect(body.reply_to).toBe('support@aecintegrations.com');
  });

  it('stage 2 states the finding and the further window to prove authority', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSuspendedEmail(fakeContext(env), {
      ...base,
      stage: 2,
      finding: 'The domain is not the company’s.',
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Our finding: The domain');
    expect(text).toContain('7 more business days');
    expect(text).toContain('prove your identity and your authority');
  });
});

describe('vendor-suspension-lifted (AECI-1623)', () => {
  it('says access is back and billing did not change', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorSuspensionLiftedEmail(
      fakeContext({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' }),
      { to: 'owner@bentley.example', vendorName: 'Bentley' },
    );
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Every seat and all editing work again');
    expect(text).toContain('did not change');
  });
});

describe('vendor-terminated (AECI-1623)', () => {
  const env = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    SUPPORT_EMAIL: 'support@aecintegrations.com',
  };
  const statement: TerminationStatement = {
    currency: 'usd',
    period_used_ends: '2026-02-01T09:30:00.000Z',
    payments: [
      {
        key: 'in_1:pi_1',
        source: 'stripe',
        period_start: '2026-01-01T00:00:00.000Z',
        period_end: '2027-01-01T00:00:00.000Z',
        paid_cents: 25_000,
        gross_cents: 22_877,
        cost_applied_cents: 16_500,
        refund_cents: 6_377,
      },
    ],
    costs: [
      {
        kind: 'staff',
        date: '2026-02-01',
        description: 'Review the edits',
        minutes: 60,
        cents: 15_000,
        logged_at: '2026-02-01T10:00:00.000Z',
      },
      {
        kind: 'third_party',
        date: '2026-02-02',
        description: 'Chargeback fee',
        minutes: null,
        cents: 1_500,
        logged_at: '2026-02-02T10:00:00.000Z',
      },
    ],
    gross_cents: 22_877,
    cost_total_cents: 16_500,
    cost_applied_cents: 16_500,
    refund_cents: 6_377,
  };
  const base = {
    to: 'seat@bentley.example',
    vendorName: 'Bentley',
    products: [
      { slug: 'microstation', name: 'MicroStation' },
      { slug: 'openroads', name: 'OpenRoads' },
    ],
    statement,
  };

  it('carries the itemized statement with the refund, and says who owns the text', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorTerminatedEmail(fakeContext(env), {
      ...base,
      subscriptionOutcomes: ['cancelled'],
      refund: 'paid',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('The Bentley account on AEC Integrations has ended');
    const text = String(body.text);
    expect(text).toContain('MicroStation and OpenRoads are on the Free plan now.');
    expect(text).toContain('Your billing is cancelled.');
    expect(text).toContain('We have refunded $63.77');
    expect(text).toContain('Review the edits, 60 minutes at $150 an hour: $150.00.');
    expect(text).toContain('Chargeback fee: $15.00.');
    expect(text).toContain('never more than the refund due: $165.00.');
    expect(text).toContain('we may correct or remove them');
    expect(text).toContain('You keep ownership of what you wrote.');
    expect(`${text}${String(body.html)}`).not.toContain('\u2014');
    expect(body.reply_to).toBe('support@aecintegrations.com');
  });

  it('does not claim a card refund for the part paid by hand', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorTerminatedEmail(fakeContext(env), {
      ...base,
      subscriptionOutcomes: ['cancelled'],
      refund: 'paid',
      manualRefundCents: 1_377,
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('We have refunded $50.00 to the card');
    expect(text).toContain('the other $13.77 by the method you paid your invoice');
  });

  it('never says a refund was made when it failed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorTerminatedEmail(fakeContext(env), {
      ...base,
      subscriptionOutcomes: ['cancelled'],
      refund: 'pending',
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('is being processed');
    expect(text).not.toContain('We have refunded');
  });

  // A failed cancel: the reconcile repairs it, so the email must not claim it happened.
  it('says billing will be cancelled within a day when a cancel failed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorTerminatedEmail(fakeContext(env), {
      ...base,
      subscriptionOutcomes: ['cancelled', 'failed'],
      refund: 'paid',
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).toContain('Your billing will be cancelled within a day.');
    expect(text).not.toContain('Your billing is cancelled.');
  });

  it('leaves the card line out with no card subscription, and states no refund', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendVendorTerminatedEmail(fakeContext(env), {
      ...base,
      products: [],
      subscriptionOutcomes: [],
      refund: 'none',
      statement: { ...statement, payments: [], refund_cents: 0, gross_cents: 0 },
    });
    const text = String(lastBody(fetchSpy).text);
    expect(text).not.toContain('Your billing');
    expect(text).toContain('There is no refund');
  });
});

describe('managed-ended (AECI-1371)', () => {
  const env = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    SUPPORT_EMAIL: 'support@aecintegrations.com',
  };
  const base = {
    to: 'seat@bentley.example',
    vendorName: 'Bentley',
    vendorSlug: 'bentley',
    dedupeKey: 'managed-ended:lic-1:hash',
  };

  it('a revoke: names the product, the reason, Free, and that nothing is removed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendManagedEndedEmail(fakeContext(env), {
      ...base,
      products: [{ slug: 'microstation', name: 'MicroStation' }],
      cause: 'revoked',
      reason: 'The invoice was <not> paid.',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Managed has ended for MicroStation');
    const text = String(body.text);
    expect(text).toContain('Managed has ended for MicroStation on AEC Integrations.');
    expect(text).toContain('It is on the Free plan from today.');
    expect(text).toContain("Bentley's other products keep their plans.");
    expect(text).toContain(
      'AEC Integrations ended the subscription. Reason: The invoice was <not> paid.',
    );
    expect(text).toContain('Everything your team entered stays live, and nothing is deleted.');
    // AECI-1419: the fields freeze as the vendor left them; AECi does not take them back.
    expect(text).toContain(
      'The Managed fields stay just as your team left them. If your team wants to change them in the future, you will need to purchase a subscription to do so.',
    );
    expect(text).not.toContain('may update them again');
    expect(text).toContain('MicroStation: https://www.aecintegrations.com/products/microstation');
    // AECI-1515: the way back is the Billing tab, with a reply as the fallback.
    expect(text).toContain(
      'To put it back on Managed, an owner on your team can assign a subscription to it from Billing in the vendor portal, or buy one there. Or reply to this email, and we will help.',
    );
    expect(String(body.html)).toContain('Open Billing');
    expect(String(body.html)).toContain('https://www.aecintegrations.com/vendor/bentley/billing');
    expect(String(body.html)).not.toContain('Open the vendor portal');
    expect(String(body.html)).toContain(EMAIL_LOGO_URL);
    expect(String(body.html)).toContain('v:roundrect');
    expect(`${text}${String(body.html)}`).not.toContain('The AEC Integrations team');
    expect(`${text}${String(body.html)}`).not.toContain('\u2014');
    expect(String(body.html)).toContain('&lt;not&gt;');
    expect(String(body.html)).not.toContain('<not>');
    expect(body.reply_to).toBe('support@aecintegrations.com');
    const headers = (fetchSpy.mock.calls.at(-1)?.[1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers['Idempotency-Key']).toContain('managed-ended:lic-1:hash');
  });

  it('a lapse of several products (E6): lists them and has no reason line', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendManagedEndedEmail(fakeContext(env), {
      ...base,
      products: [
        { slug: 'a', name: 'Alpha' },
        { slug: 'b', name: 'Beta' },
        { slug: 'c', name: 'Gamma' },
      ],
      cause: 'lapsed',
      reason: null,
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('Managed has ended for Alpha, Beta and Gamma');
    const text = String(body.text);
    expect(text).toContain('They are on the Free plan from today.');
    expect(text).toContain('The subscriptions reached their end date and were not renewed.');
    expect(text).not.toContain('Reason:');
    expect(text).toContain(
      'To put them back on Managed, an owner on your team can assign a subscription to each one from Billing in the vendor portal, or buy more there.',
    );
  });

  it('has no Billing button when the site URL is unset (AECI-1515)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendManagedEndedEmail(fakeContext({ SUPPORT_EMAIL: env.SUPPORT_EMAIL }), {
      ...base,
      products: [{ slug: 'a', name: 'Alpha' }],
      cause: 'released',
      reason: null,
    });
    const body = lastBody(fetchSpy);
    expect(String(body.html)).not.toContain('Open Billing');
    expect(String(body.text)).toContain('from Billing in the vendor portal');
  });

  it('a release reads in the singular', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendManagedEndedEmail(fakeContext(env), {
      ...base,
      products: [{ slug: 'a', name: 'Alpha' }],
      cause: 'released',
      reason: null,
    });
    expect(String(lastBody(fetchSpy).text)).toContain('The subscription was released.');
  });

  it('a lapse with too few licenses adds the carry-over line (AECI-1405), and only then', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const opts = {
      ...base,
      products: [{ slug: 'a', name: 'Alpha' }],
      cause: 'lapsed' as const,
      reason: null,
    };
    const line =
      'You had fewer subscriptions than products. The products assigned longest kept theirs.';
    await sendManagedEndedEmail(fakeContext(env), { ...opts, fewerLicenses: true });
    expect(String(lastBody(fetchSpy).text)).toContain(line);
    expect(String(lastBody(fetchSpy).html)).toContain(line);
    await sendManagedEndedEmail(fakeContext(env), opts);
    expect(String(lastBody(fetchSpy).text)).not.toContain(line);
  });
});

describe('license-release-request-alert (AECI-1373)', () => {
  const request = {
    requestId: 'req-1',
    licenseId: 'lic-1',
    vendorName: 'Bentley',
    productName: 'MicroStation',
    licenseSource: 'invoice',
    endsAt: '2027-06-30T00:00:00.000Z',
    reason: 'We retired <MicroStation> in favour of <b>OpenRoads</b>',
    requesterEmail: 'owner@bentley.example',
  };
  const env = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    SUPPORT_EMAIL: 'support@aecintegrations.com',
  };

  it('sends the request to SUPPORT_EMAIL with reply-to set to the seat', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendLicenseReleaseRequestAlert(fakeContext(env), {
      request,
      dedupeKey: 'license-release-request-alert:req-1',
      entity: { type: 'billing_account', id: 'ba-1' },
    });
    expect(outcome).toBe('sent');
    const body = lastBody(fetchSpy);
    expect(body.to).toBe('support@aecintegrations.com');
    expect(body.reply_to).toBe('owner@bentley.example');
    expect(body.subject).toBe('[AECi] Early unassign request: Bentley, MicroStation');
    const text = String(body.text);
    expect(text).toContain(
      'Bentley asked us to take its subscription off MicroStation before renewal.',
    );
    expect(text).toContain('Term ends: 2027-06-30');
    expect(text).toContain('Subscription id: lic-1');
    expect(text).toContain('Request id: req-1');
    expect(text).toContain('/admin/requests');
    expect(String(body.html)).not.toContain('<b>OpenRoads</b>');
    expect(sendTags()).toEqual([['outcome:sent', 'template:license-release-request-alert']]);
    const headers = (fetchSpy.mock.calls.at(-1)?.[1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers['Idempotency-Key']).toContain('license-release-request-alert:req-1');
  });

  it('says monthly for a license with no end, and sends no reply-to without a seat email', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicenseReleaseRequestAlert(fakeContext(env), {
      request: { ...request, endsAt: null, requesterEmail: null },
      dedupeKey: 'license-release-request-alert:req-2',
    });
    const body = lastBody(fetchSpy);
    expect(body.reply_to).toBeUndefined();
    expect(String(body.text)).toContain('Term ends: monthly, no end date');
    expect(String(body.text)).toContain('Seat: not known');
  });

  it('skips when SUPPORT_EMAIL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(
      await sendLicenseReleaseRequestAlert(fakeContext(), {
        request,
        dedupeKey: 'license-release-request-alert:req-3',
      }),
    ).toBe('skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('license-unassigned-reminder (AECI-1512)', () => {
  const SITE = {
    SUPPORT_EMAIL: 'support@aecintegrations.com',
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
  };
  const BASE = {
    to: 'owner@acme.com',
    dedupeKey: 'license-unassigned-reminder:ba-1:2026-10-13:p-1',
    billingAccountId: 'ba-1',
    vendorName: 'Acme',
    vendorSlug: 'acme',
  };

  it('names the count, the Free products and the end date, and links Billing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicenseUnassignedReminderEmail(fakeContext(SITE), {
      ...BASE,
      unassignedCount: 2,
      freeProductNames: ['Acme Build', 'Acme Field'],
      endsAt: '2027-01-31T00:00:00.000Z',
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('2 Managed subscriptions are not on a product yet');
    expect(body.reply_to).toBe('support@aecintegrations.com');
    const text = String(body.text);
    expect(text).toContain(
      'Acme has 2 Managed subscriptions on AEC Integrations that are not on a product yet.',
    );
    expect(text).toContain('still on the Free plan: Acme Build and Acme Field.');
    expect(text).toContain('until January 31, 2027');
    expect(text).toContain('https://www.aecintegrations.com/vendor/acme/billing');
    expect(sendTags()).toContainEqual(['outcome:sent', 'template:license-unassigned-reminder']);
  });

  it('shortens a long product list and drops the end line for an open-ended license', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendLicenseUnassignedReminderEmail(fakeContext(SITE), {
      ...BASE,
      unassignedCount: 1,
      freeProductNames: ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
      endsAt: null,
    });
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe('1 Managed subscription is not on a product yet');
    const text = String(body.text);
    expect(text).toContain('A, B, C, D, E and 2 more.');
    expect(text).not.toContain('runs until');
  });
});

// ─── Vendor claim nudge (AECI-1305) ───────────────────────────────────────────

describe('sendVendorClaimNudgeEmail (AECI-1305)', () => {
  const SITE = {
    PUBLIC_SITE_URL: 'https://www.aecintegrations.com',
    EMAIL_BCC: 'ops@aecintegrations.com',
  };
  const opts = {
    to: 'person@vendor.example',
    profileId: 'p-1',
    marketingMuteToken: 'mkt-1',
    dedupeKey: 'vendor-claim-nudge:p-1',
  };

  it('sends the claim offer with one button to /vendor-program, under vendor-claim-nudge', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    expect(await sendVendorClaimNudgeEmail(fakeContext(SITE), opts)).toBe('sent');

    expect(sendTags()).toEqual([['outcome:sent', 'template:vendor-claim-nudge']]);
    const body = lastBody(fetchSpy);
    expect(body.subject).toBe("Your company's listing on AEC Integrations");
    const text = String(body.text);
    expect(text).toContain('When you signed up, you told us you work at an AEC software company.');
    expect(text).toContain('which we call claiming. It is free.');
    expect(text).toMatch(
      /See how claiming works: https:\/\/www\.aecintegrations\.com\/vendor-program\?utm_source=email&utm_campaign=vendor-claim-nudge/,
    );
    // No plan pitch and no imperative upsell (marketing copy rules). Replying is
    // free since AECI-1590, but this email does not list features.
    expect(text).not.toMatch(/Managed|reply to reviews|Get a |Claim now/);
    expect(String(body.html)).toContain(EMAIL_LOGO_URL);
  });

  it('meets counsel Q30: an advertisement label first, no account age, no claim-for-the-company implication (AECI-1595)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendVendorClaimNudgeEmail(fakeContext(SITE), opts);

    const body = lastBody(fetchSpy);
    const text = String(body.text);
    // The heading is the first text part, so the label is the first body paragraph.
    expect(text.split('\n\n').slice(0, 3)).toEqual([
      "Your company's listing on AEC Integrations",
      'This is an advertisement from AEC Integrations.',
      'You have an account on AEC Integrations, the directory of integrations between software products used in architecture, engineering and construction. When you signed up, you told us you work at an AEC software company.',
    ]);
    // The sweep reaches accounts 3 to 365 days old, so no line may date the account.
    expect(text).not.toMatch(/few days ago|days ago|recently created|just created/i);
    // Counsel Q30.2: the reader is never told they can claim, or that they speak for it.
    expect(text).not.toMatch(/after you claim|you can claim|on behalf of your company/i);
    expect(text).toContain('A claim is made for the company by someone who can act for it.');
    // The inbox preview is the claiming paragraph, not the label.
    expect(String(body.html)).toMatch(
      /mso-hide:all[^>]*>Your company's products, and the integrations between them/,
    );
  });

  it('carries an RFC 8058 one-click opt-out and an untagged footer link to the marketing page', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendVendorClaimNudgeEmail(fakeContext(SITE), opts);

    const body = lastBody(fetchSpy);
    expect(body.headers).toEqual({
      'List-Unsubscribe':
        '<https://www.aecintegrations.com/api/notifications/marketing/mute?token=mkt-1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(String(body.text)).toContain(
      'We send this email once, and only because you said you work at an AEC software company. Unsubscribing stops all marketing email from us.\nUnsubscribe from marketing email: https://www.aecintegrations.com/notifications/mute?token=mkt-1&list=marketing',
    );
    expect(String(body.html)).toContain(
      'href="https://www.aecintegrations.com/notifications/mute?token=mkt-1&amp;list=marketing"',
    );
  });

  it('sends no operator copy and no bcc, even with EMAIL_BCC set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendVendorClaimNudgeEmail(fakeContext(SITE), opts);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastBody(fetchSpy).bcc).toBeUndefined();
  });

  it('omits every link and the opt-out headers when PUBLIC_SITE_URL is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());

    await sendVendorClaimNudgeEmail(fakeContext(), opts);

    const body = lastBody(fetchSpy);
    expect(String(body.text)).not.toContain('http');
    expect(String(body.text)).not.toContain('undefined');
    expect(body.headers).toBeUndefined();
  });

  it('is suppressed off production: an outside address gets nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await sendVendorClaimNudgeEmail(fakeContext({ ...SITE, ENV: 'demo' }), opts)).toBe(
      'suppressed',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ─── AECI-1620: attachments and `legal-terms-change` ─────────────────────────

describe('attachments on the transactional send (AECI-1620)', () => {
  const PDF_B64 = bytesToBase64(new TextEncoder().encode('%PDF-1.7\nx\n%%EOF\n'));
  const ATTACHED = {
    to: 'seat@vendor.example',
    subject: 'S',
    template: 'legal-terms-change' as const,
    text: 'Body',
    attachments: [
      { filename: 'aeci-vendor-terms-v1.4.pdf', content: PDF_B64, contentType: 'application/pdf' },
    ],
  };

  it('passes the file to Resend as base64 that decodes to a PDF, typed as a PDF, with no bcc', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendTransactionalEmail(
      fakeContext({ EMAIL_BCC: 'ops@aecintegrations.com' }),
      ATTACHED,
    );
    expect(outcome).toBe('sent');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = lastBody(fetchSpy) as {
      bcc?: unknown;
      attachments: { filename: string; content: string; content_type: string }[];
    };
    expect(body.bcc).toBeUndefined();
    // AECI-1992: Resend's REST field is `content_type`; without it the PDF arrived as
    // application/octet-stream.
    expect(body.attachments).toEqual([
      { filename: 'aeci-vendor-terms-v1.4.pdf', content: PDF_B64, content_type: 'application/pdf' },
    ]);
    expect(atob(body.attachments[0]!.content).startsWith('%PDF-')).toBe(true);
  });

  it('sends the separate operator copy without the file', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext({ EMAIL_BCC: 'ops@aecintegrations.com' }), {
      ...ATTACHED,
      operatorCopy: { notification: 'mailing-list-welcome-operator-copy', text: 'Copy body' },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const copy = JSON.parse(String((fetchSpy.mock.calls[1]![1] as RequestInit).body)) as Record<
      string,
      unknown
    >;
    expect(copy.subject).toBe('COPY: S');
    expect(copy).not.toHaveProperty('attachments');
    expect(copy).not.toHaveProperty('bcc');
  });

  it('hashes the attachment into the Idempotency-Key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const key = async (content: string) => {
      fetchSpy.mockClear();
      await sendTransactionalEmail(fakeContext(), {
        ...ATTACHED,
        attachments: [{ filename: 'a.pdf', content, contentType: 'application/pdf' }],
        dedupeKey: 'legal-terms-change:vendor_terms:1.4:v1:h',
      });
      return new Headers((fetchSpy.mock.calls[0]![1] as RequestInit).headers).get(
        'Idempotency-Key',
      );
    };
    expect(await key('JVBERi0x')).not.toBe(await key('JVBERi0y'));
  });

  it('gives a send with an attachment a longer timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendTransactionalEmail(fakeContext(), ATTACHED);
    await sendTransactionalEmail(fakeContext(), { ...ATTACHED, attachments: undefined });
    expect(timeout.mock.calls.map((c) => c[0])).toEqual([30_000, 5000]);
  });

  it('encodes a large file in chunks without overflowing the stack', () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 7).map((_, i) => i % 251);
    const b64 = bytesToBase64(big);
    expect(b64.length).toBe(Math.ceil(big.length / 3) * 4);
    expect(Buffer.from(b64, 'base64').equals(Buffer.from(big))).toBe(true);
  });
});

describe('sendLegalTermsChangeEmail (AECI-1620)', () => {
  const SITE = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
  const base: LegalTermsChangeSubject = {
    to: 'seat@vendor.example',
    document: 'vendor_terms',
    version: '1.4',
    effectiveDay: '2027-01-15',
    summary: ['The <b>liability</b> cap changes & more.', 'Notices go to the seat.'],
    closing: 'vendor-terms',
    expeditedReason: null,
    vendorSlug: 'bentley',
    pdfBase64: 'JVBERi0=',
    dedupeKey: 'legal-terms-change:vendor_terms:1.4:v1:h',
    entity: { type: 'legal_version', id: 'lv1' },
  };
  const render = async (over: Partial<LegalTermsChangeSubject> = {}, env: Partial<Env> = {}) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendLegalTermsChangeEmail(
      fakeContext({ ...SITE, SUPPORT_EMAIL: 'support@aecintegrations.com', ...env }),
      { ...base, ...over },
    );
    const body = lastBody(fetchSpy) as Record<string, unknown> & {
      attachments: { filename: string; content_type: string }[];
    };
    return { outcome, body, text: String(body.text), html: String(body.html) };
  };

  it('carries the four parts, the heading and the footer note, with no em dash', async () => {
    const { outcome, body, text, html } = await render();
    expect(outcome).toBe('sent');
    expect(body.subject).toBe('Version 1.4 of the Vendor Terms takes effect on January 15, 2027');
    expect(text.startsWith('A new version of the Vendor Terms\n')).toBe(true);
    expect(text).toContain(
      'Version 1.4 of the AEC Integrations Vendor Terms takes effect on January 15, 2027. Until then the current version applies.',
    );
    expect(text).toContain('What changes:\n\n- The <b>liability</b> cap changes & more.');
    expect(text).toMatch(
      /Read version 1\.4: https:\/\/www\.aecintegrations\.com\/legal\/vendor-terms\/v1\.4\?/,
    );
    expect(text).toContain('A PDF copy is attached so you can save it.');
    expect(text).toContain(
      'If you keep using the portal after January 15, 2027, the new version applies to your company. If you do not agree, give up your claim before that date.',
    );
    expect(text).toContain('It is a legal notice, so it has no unsubscribe link.');
    expect(body.attachments[0]!.filename).toBe('aeci-vendor-terms-v1.4.pdf');
    expect(body.attachments[0]!.content_type).toBe('application/pdf');
    expect(body.reply_to).toBe('support@aecintegrations.com');
    expect(body.headers).toBeUndefined();
    // Escaped in HTML.
    expect(html).toContain('The &lt;b&gt;liability&lt;/b&gt; cap changes &amp; more.');
    expect(html).not.toContain('<b>liability</b>');
    expect(`${text}${html}${String(body.subject)}`).not.toMatch(/—/);
    // No portal button without an acceptance.
    expect(text).not.toContain('Open the vendor portal');
  });

  it('Vendor Terms needing acceptance asks an owner seat and links the company portal', async () => {
    const { text } = await render({ closing: 'vendor-terms-accept' });
    expect(text).toContain(
      'This change needs your acceptance. An owner seat at your company will be asked to accept version 1.4 in the vendor portal. Until an owner seat accepts, the earlier version applies to your company.',
    );
    expect(text).toMatch(
      /Open the vendor portal: https:\/\/www\.aecintegrations\.com\/vendor\/bentley\?/,
    );
  });

  it.each([
    ['law', 'This version takes effect in less than 30 days because the law requires the change.'],
    ['error', 'This version takes effect in less than 30 days because it corrects an error.'],
  ] as const)('adds the %s expedited sentence before the closing', async (reason, sentence) => {
    const { text } = await render({ expeditedReason: reason });
    expect(text.indexOf(sentence)).toBeGreaterThan(text.indexOf('A PDF copy'));
    expect(text.indexOf(sentence)).toBeLessThan(text.indexOf('If you keep using'));
  });

  it('Managed plan: no acceptance binds at the next renewal or purchase', async () => {
    const { body, text } = await render({ document: 'managed_plan', closing: 'managed-binds' });
    expect(body.subject).toBe(
      'Version 1.4 of the Managed Plan Agreement takes effect on January 15, 2027',
    );
    expect(text).toContain(
      'It applies from your next renewal or your next purchase, whichever comes first.',
    );
    expect(text).toContain('/legal/managed-plan-agreement/v1.4?');
    expect(body.attachments[0]!.filename).toBe('aeci-managed-plan-agreement-v1.4.pdf');
    expect(text).not.toContain('Open the vendor portal');
  });

  it('Managed plan, monthly, needs acceptance: asks, with no cancel wording', async () => {
    const { text } = await render({ document: 'managed_plan', closing: 'managed-monthly-accept' });
    expect(text).toContain(
      'For this change we ask an owner seat at your company to accept version 1.4 in the vendor portal.',
    );
    expect(text).toContain('Open the vendor portal');
    expect(text).not.toMatch(/cancel|end at the end|not renew|charge/i);
  });

  it('Managed plan, monthly with other subscriptions too: says when the version applies to those', async () => {
    const { text } = await render({
      document: 'managed_plan',
      closing: 'managed-monthly-accept',
      otherSubscriptions: true,
    });
    const ask =
      'For this change we ask an owner seat at your company to accept version 1.4 in the vendor portal.';
    const others =
      'For your other subscriptions it applies from your next renewal or your next purchase, whichever comes first.';
    expect(text).toContain(`${ask}\n\n${others}`);
    // The flag means nothing on any other closing.
    expect(
      (
        await render({
          document: 'managed_plan',
          closing: 'managed-binds',
          otherSubscriptions: true,
        })
      ).text,
    ).not.toContain('For your other subscriptions');
  });

  it('the expedited sentence never rides a Managed plan notice', async () => {
    const { text } = await render({
      document: 'managed_plan',
      closing: 'managed-binds',
      expeditedReason: 'law',
    });
    expect(text).not.toContain('less than 30 days');
  });

  it('is suppressed for an outside address on demo, like every external email', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    expect(await sendLegalTermsChangeEmail(fakeContext({ ...SITE, ENV: 'demo' }), base)).toBe(
      'suppressed',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // AECI-2234: a first version in force has no current or earlier version to name.
  it.each([
    ['vendor_terms', 'vendor-terms', 'Vendor Terms'],
    ['vendor_terms', 'vendor-terms-accept', 'Vendor Terms'],
    ['listing_accuracy', 'vendor-policy', 'Listing Accuracy Policy'],
    ['managed_plan', 'managed-binds', 'Managed Plan Agreement'],
    ['managed_plan', 'managed-monthly-accept', 'Managed Plan Agreement'],
    ['terms', 'reader-terms', 'Terms of Service'],
    ['terms', 'reader-terms-accept', 'Terms of Service'],
    ['privacy', 'reader-privacy', 'Privacy Policy'],
  ] as const)(
    'a first version (%s, %s) says it is the first and names no current or earlier version',
    async (document, closing, title) => {
      const { text, html } = await render({ document, closing, firstInForce: true });
      const lead = `Version 1.4 of the AEC Integrations ${title} takes effect on January 15, 2027. It is the first version of the ${title} to take effect.`;
      expect(text).toContain(lead);
      expect(html).toContain(lead);
      expect(`${text}${html}`).not.toMatch(/current version|earlier version/i);
    },
  );

  // AECI-2478 (ruling 97): a first version may be published the day before it takes effect.
  // The publish never records an expedited reason on it, so no line claims or explains a
  // notice period: the email reads the same for a near date as for a far one.
  it.each([
    ['vendor_terms', 'vendor-terms'],
    ['vendor_terms', 'vendor-terms-accept'],
    ['listing_accuracy', 'vendor-policy'],
    ['managed_plan', 'managed-monthly-accept'],
    ['terms', 'reader-terms-accept'],
    ['privacy', 'reader-privacy'],
  ] as const)(
    'a first version dated tomorrow (%s, %s) states no notice period',
    async (document, closing) => {
      const { text, html, body } = await render({
        document,
        closing,
        effectiveDay: '2026-12-11',
        firstInForce: true,
        expeditedReason: null,
      });
      const all = `${String(body.subject)}${text}${html}`;
      expect(all).toContain('December 11, 2026');
      expect(all).not.toMatch(/30 days|thirty|expedit|less than|days before|in advance/i);
    },
  );

  it('a first version keeps the rest of each accept closing', async () => {
    const vendor = await render({ closing: 'vendor-terms-accept', firstInForce: true });
    expect(vendor.text).toContain(
      'This change needs your acceptance. An owner seat at your company will be asked to accept version 1.4 in the vendor portal.\n',
    );
    expect(vendor.text).toMatch(/Open the vendor portal: /);
    const reader = await render({
      document: 'terms',
      closing: 'reader-terms-accept',
      vendorSlug: null,
      firstInForce: true,
    });
    expect(reader.text).toContain(
      'Because this change reduces your rights, it applies to your account only after you accept it. The next time you sign in, we will ask you to tick a box to accept it. It never applies to a claim that arose before January 15, 2027.',
    );
  });

  it('names the attachment from the document slug', () => {
    expect(legalNoticeAttachmentName('vendor_terms', '1.4')).toBe('aeci-vendor-terms-v1.4.pdf');
    expect(legalNoticeAttachmentName('terms', '1.2')).toBe('aeci-terms-v1.2.pdf');
  });

  // AECI-1637: the account notice of a Terms of Service or Privacy Policy version.
  it.each([
    [
      'terms',
      'reader-terms',
      'If you keep using the service after January 15, 2027, the new version applies to you.',
    ],
    [
      'terms',
      'reader-terms-accept',
      'Because this change reduces your rights, it applies to your account only after you accept it. The next time you sign in, we will ask you to tick a box to accept it. Until you do, the earlier version applies. It never applies to a claim that arose before January 15, 2027.',
    ],
    ['privacy', 'reader-privacy', 'The new version applies from January 15, 2027.'],
  ] as const)(
    '%s, %s: the closing, the account note and the PDF, sent as legal-account-change',
    async (document, closing, line) => {
      const { body, text, html } = await render({
        document,
        closing,
        vendorSlug: null,
        dedupeKey: `legal-account-change:${document}:1.4:u1`,
      });
      const title = document === 'terms' ? 'Terms of Service' : 'Privacy Policy';
      expect(body.subject).toBe(`Version 1.4 of the ${title} takes effect on January 15, 2027`);
      expect(text).toContain(line);
      expect(text).toContain(
        'You are receiving this notice because you have an account on AEC Integrations. It is a legal notice, so it has no unsubscribe link. Reply to this email with any question.',
      );
      expect(text).toContain(`/legal/${document}/v1.4?`);
      expect(text).toContain('A PDF copy is attached so you can save it.');
      expect(body.attachments[0]!.filename).toBe(`aeci-${document}-v1.4.pdf`);
      expect(text).not.toContain('Open the vendor portal');
      expect(text).not.toContain("your company's account");
      expect((body.tags as { name: string; value: string }[]) ?? []).toContainEqual({
        name: 'notification_id',
        value: 'legal-account-change',
      });
      expect(`${text}${html}${String(body.subject)}`).not.toMatch(/—/);
    },
  );
});

// ─── AECI-1690: a new agreement version in the 45-day renewal notice ─────────

describe('entitlement-expiring with a new Managed Plan Agreement version (AECI-1690)', () => {
  const PDF_B64 = bytesToBase64(new TextEncoder().encode('%PDF-1.7\nx\n%%EOF\n'));
  const SITE = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
  const SUBJECT = {
    to: 'seat@vendor.example',
    vendorName: 'Autodesk',
    periodEndDay: '2027-03-15',
    daysRemaining: 45,
    licenseCount: 1,
    productNames: ['Revit'],
    sources: ['stripe'],
    renewingLicenseCount: 1,
    termsChange: true,
  };
  const NEW = {
    version: '1.2',
    effectiveDay: '2027-02-01',
    inForce: false,
    summary: ['The refund window is <30> days & more.', 'Notices go to owner seats.'],
    pdfBase64: PDF_B64,
  };

  it('names the version and date, lists the summary, links the fixed copy, attaches the PDF', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendEntitlementExpiringEmail(fakeContext(SITE), { ...SUBJECT, newVersion: NEW });
    const body = lastBody(fetchSpy) as Record<string, unknown> & {
      attachments: { filename: string; content: string }[];
    };
    const text = String(body.text);
    const html = String(body.html);
    const lead = 'Your Autodesk plan on AEC Integrations runs until March 15, 2027.';
    const block =
      'Version 1.2 of the Managed Plan Agreement takes effect on February 1, 2027. It applies to your subscriptions from the renewal on March 15, 2027.';
    // Straight after the lead, before the price paragraphs.
    expect(text.indexOf(block)).toBeGreaterThan(text.indexOf(lead));
    expect(text.indexOf(block)).toBeLessThan(text.indexOf('It covers 1 Managed subscription'));
    expect(text.indexOf(block)).toBeLessThan(text.indexOf('Managed is $25 a month'));
    expect(text).toContain('What changes:\n\n- The refund window is <30> days & more.');
    expect(text).toMatch(
      /Read version 1\.2: https:\/\/www\.aecintegrations\.com\/legal\/managed-plan-agreement\/v1\.2\?/,
    );
    expect(text).toContain('A PDF copy of version 1.2 is attached so you can save it.');
    // The one-line form gives way to the block: the living page is not the link.
    expect(text).not.toContain('A new version of the Managed Plan Agreement applies from');
    expect(text).not.toMatch(/\/legal\/managed-plan-agreement\?/);
    // Escaped in HTML.
    expect(html).toContain('The refund window is &lt;30&gt; days &amp; more.');
    expect(html).not.toContain('<30>');
    expect(html).toContain('/legal/managed-plan-agreement/v1.2?');
    expect(body.attachments).toEqual([
      {
        filename: 'aeci-managed-plan-agreement-v1.2.pdf',
        content: PDF_B64,
        content_type: 'application/pdf',
      },
    ]);
    expect(atob(body.attachments[0]!.content).startsWith('%PDF-')).toBe(true);
    expect(`${text}${html}`).not.toMatch(/—/);
  });

  it('sends the operator a COPY: without the attachment, and no bcc on the vendor send', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendEntitlementExpiringEmail(
      fakeContext({ ...SITE, EMAIL_BCC: 'ops@aecintegrations.com' }),
      { ...SUBJECT, newVersion: NEW },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const bodies = fetchSpy.mock.calls.map(
      (c) => JSON.parse(String((c[1] as RequestInit).body)) as Record<string, unknown>,
    );
    expect(bodies[0]).not.toHaveProperty('bcc');
    expect(bodies[0]).toHaveProperty('attachments');
    const copy = bodies[1]!;
    expect(String(copy.subject).startsWith('COPY: ')).toBe(true);
    expect(copy).not.toHaveProperty('attachments');
    expect(String(copy.text)).toContain('Version 1.2 of the Managed Plan Agreement');
  });

  it('a refused PDF sends the block without the attachment or its sentence', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendEntitlementExpiringEmail(
      fakeContext({ ...SITE, EMAIL_BCC: 'ops@aecintegrations.com' }),
      { ...SUBJECT, newVersion: { ...NEW, pdfBase64: null, inForce: true } },
    );
    // No attachment: the usual bcc, no separate copy.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = lastBody(fetchSpy);
    expect(body).not.toHaveProperty('attachments');
    expect(body.bcc).toEqual(['ops@aecintegrations.com']);
    const text = String(body.text);
    expect(text).toContain(
      'Version 1.2 of the Managed Plan Agreement took effect on February 1, 2027.',
    );
    expect(text).not.toContain('attached');
  });

  it('without a new version the notice is as before', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    await sendEntitlementExpiringEmail(fakeContext(SITE), SUBJECT);
    const body = lastBody(fetchSpy);
    const text = String(body.text);
    expect(body).not.toHaveProperty('attachments');
    expect(text).toContain(
      'A new version of the Managed Plan Agreement applies from March 15, 2027.',
    );
    expect(text).toMatch(/\/legal\/managed-plan-agreement\?/);
    expect(text).not.toContain('What changes:');
  });
});

// ─── AECI-1870: the day the first versions take effect ───────────────────────

describe('sendLegalFirstEffectiveEmail (AECI-1870, ruling 69)', () => {
  const SITE = { PUBLIC_SITE_URL: 'https://www.aecintegrations.com' };
  const ALL: LegalFirstEffectiveSubject['documents'] = [
    { document: 'review_guidelines', version: '1.1' },
    { document: 'vendor_terms', version: '1.4' },
    { document: 'terms', version: '1.2' },
    { document: 'privacy', version: '1.2' },
    { document: 'managed_plan', version: '1.2' },
    { document: 'listing_accuracy', version: '1.1' },
  ];
  const base: LegalFirstEffectiveSubject = {
    to: 'reader@example.com',
    effectiveDay: '2027-01-15',
    documents: ALL,
    ownerSeat: false,
    dedupeKey: 'legal-first-effective:2027-01-15:u1',
    entity: { type: 'legal_effective_day', id: '2027-01-15' },
  };
  const render = async (over: Partial<LegalFirstEffectiveSubject> = {}) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
    const outcome = await sendLegalFirstEffectiveEmail(
      fakeContext({ ...SITE, SUPPORT_EMAIL: 'support@aecintegrations.com' }),
      { ...base, ...over },
    );
    const body = lastBody(fetchSpy) as Record<string, unknown>;
    return { outcome, body, text: String(body.text), html: String(body.html) };
  };
  const OWNER_LINE =
    'The next time you sign in to the vendor portal, it will ask an owner seat to accept the Vendor Terms. Your listing stays claimed while it waits.';
  const APART =
    'Apart from that, there is nothing you need to do. If a later version reduces your rights, we will ask you to accept it the next time you sign in.';
  const NOTHING =
    'There is nothing you need to do. If a later version reduces your rights, we will ask you to accept it the next time you sign in.';

  it('carries the approved subject, heading, lead and list, in order, with no em dash', async () => {
    const { outcome, body, text, html } = await render();
    expect(outcome).toBe('sent');
    expect(body.subject).toBe('Our legal documents are now in force');
    expect(text.startsWith('Our legal documents are now in force\n')).toBe(true);
    expect(html).toContain('Our legal documents took effect on January 15, 2027.');
    expect(text).toContain(
      'At 12:00 UTC on January 15, 2027, the first in-force versions of our legal documents took effect. Before today each was published as a draft.',
    );
    const lines = text.split('\n').filter((l) => l.startsWith('- '));
    expect(lines.map((l) => l.replace(/ https:\S+$/, ''))).toEqual([
      '- Terms of Service, version 1.2, in force from January 15, 2027.',
      '- Privacy Policy, version 1.2, in force from January 15, 2027.',
      '- Vendor Terms, version 1.4, in force from January 15, 2027.',
      '- Managed Plan Agreement, version 1.2, in force from January 15, 2027.',
      '- Listing Accuracy Policy, version 1.1, in force from January 15, 2027.',
      '- Review Guidelines, version 1.1, in force from January 15, 2027.',
    ]);
    expect(lines[0]).toMatch(/ https:\/\/www\.aecintegrations\.com\/legal\/terms\?/);
    expect(html).toMatch(
      /<a href="https:\/\/www\.aecintegrations\.com\/legal\/vendor-terms\?[^"]*"[^>]*>Vendor Terms<\/a>, version 1\.4/,
    );
    expect(body.reply_to).toBe('support@aecintegrations.com');
    expect(body.headers).toBeUndefined();
    expect(body.attachments).toBeUndefined();
    const all = `${text}${html}${String(body.subject)}`;
    expect(all).not.toMatch(/—/);
    expect(all).not.toMatch(/has changed/i);
    expect(text).toContain(OPERATOR_POSTAL_ADDRESS.split('\n')[0]!);
  });

  it('everyone else reads that there is nothing to do', async () => {
    const { text } = await render();
    expect(text).toContain(NOTHING);
    expect(text).not.toContain(OWNER_LINE);
  });

  it('an owner seat reads the acceptance line when the Vendor Terms are in the list', async () => {
    const { text } = await render({ ownerSeat: true });
    expect(text).toContain(OWNER_LINE);
    expect(text).toContain(APART);
    expect(text.indexOf(OWNER_LINE)).toBeLessThan(text.indexOf(APART));
    expect(text).not.toContain(`\n\n${NOTHING}`);
  });

  it('an owner seat reads no acceptance line when the Vendor Terms are not in the list', async () => {
    const { text } = await render({
      ownerSeat: true,
      documents: [{ document: 'terms', version: '1.2' }],
    });
    expect(text).not.toContain(OWNER_LINE);
    expect(text).toContain(NOTHING);
  });
});
