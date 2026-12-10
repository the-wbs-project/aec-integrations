import { z } from 'zod';

import { LegalPublishableDocumentSchema } from './agreement-schemas';
import {
  isLegalCompanyNoticeDocument,
  isLegalPolicyDocument,
  type LegalPublishableDocument,
} from './agreements';
import { LEGAL_DOCUMENT_SLUGS } from './legal-moment';

/**
 * Published legal versions (AECI-1688). Source of truth: `STAGE_1_SPEC.md` §27.5,
 * `DATABASE_SCHEMA.md` §8.6i (`legal_versions`), `API_CONTRACTS.md` §6.10 "Legal
 * versions", `ADMIN_PANEL_SPEC.md` §5.22, ADR 0054.
 *
 *   GET  /api/admin/legal-versions             behind `requireAdmin()`. A read: never rate-limited.
 *   POST /api/admin/legal-versions             behind `requireAdmin()` then `rateLimit('write')`.
 *   POST /api/admin/legal-versions/:id/notice  the same guard and limiter (AECI-1620).
 *
 * Publishing records one version listed in `LEGAL_AGREEMENT_UPCOMING_VERSIONS` or, since
 * AECI-1637, `LEGAL_READER_UPCOMING_VERSIONS` (the Terms of Service and Privacy Policy), with
 * its summary, its two operator-set flags and the hash of its CI-built PDF. After the
 * row commits, a material version enqueues its change notice (`legal-terms-change`,
 * AECI-1620), one message per affected company (or, for a reader document, per 25
 * accounts: `legal-account-change`, AECI-1637), and records the outcome on the row.
 * The `/notice` route sends it again. The acceptance screen (AECI-1677) and reader
 * accounts (AECI-1637) read the row later. The effective date is never typed: it comes
 * from the upcoming map.
 */

/** Bullets per summary. */
export const LEGAL_SUMMARY_MAX_BULLETS = 10;
/** Characters per bullet. */
export const LEGAL_SUMMARY_BULLET_MAX = 300;
/**
 * The notice window: a version takes effect at least this many days after its publish. Not
 * a document's first version (AECI-2478, ruling 97, `legalPublishIsFirstVersion`): that one
 * needs only a future moment.
 */
export const LEGAL_NOTICE_WINDOW_DAYS = 30;
/** The largest PDF a publish accepts. */
export const LEGAL_PDF_MAX_BYTES = 5 * 1024 * 1024;

/**
 * The R2 key `legal-pdf.yml` uploads to: `legal/<slug>/v<version>.pdf`. Callers pass a
 * version read from `LEGAL_AGREEMENT_UPCOMING_VERSIONS`, never a request field, so the
 * key is built from code constants only.
 */
export function legalPdfKey(document: LegalPublishableDocument, version: string): string {
  return `legal/${LEGAL_DOCUMENT_SLUGS[document]}/v${version}.pdf`;
}

/** document → its title, as the change-notice email names it (AECI-1620). */
export const LEGAL_DOCUMENT_TITLES = {
  vendor_terms: 'Vendor Terms',
  managed_plan: 'Managed Plan Agreement',
  terms: 'Terms of Service',
  privacy: 'Privacy Policy',
  listing_accuracy: 'Listing Accuracy Policy',
  review_guidelines: 'Review Guidelines',
} as const satisfies Record<LegalPublishableDocument, string>;

/** `/legal/<slug>/v<version>`, site-relative: the version's own page. */
export function legalVersionPagePath(document: LegalPublishableDocument, version: string): string {
  return `/legal/${LEGAL_DOCUMENT_SLUGS[document]}/v${version}`;
}

/**
 * Order two version strings by number, part by part: `-1`, `0` or `1`. `'1.10'` is
 * after `'1.9'`. A part that is not a number reads as 0.
 */
export function compareLegalVersions(a: string, b: string): number {
  const pa = a.split('.').map((p) => Number.parseInt(p, 10) || 0);
  const pb = b.split('.').map((p) => Number.parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * `details.reason` on a `422 LEGAL_NOTICE_WINDOW`. `passed`: the effective moment is not in
 * the future, so only moving the date helps. `too_soon`: it is less than 30 days away, so
 * move the date or, for the Vendor Terms, give an expedited reason. A document's first version
 * is never `too_soon` (AECI-2478): it only has to be in the future.
 */
export const LEGAL_NOTICE_WINDOW_REASONS = ['passed', 'too_soon'] as const;
export type LegalNoticeWindowReason = (typeof LEGAL_NOTICE_WINDOW_REASONS)[number];

/**
 * Why a Vendor Terms version may take effect inside the notice window
 * (`vendor-terms.md` "Changes"): a change the law requires, or a correction of an error.
 * Since AECI-1969 a Listing Accuracy Policy or Review Guidelines version may carry one
 * too: the Vendor Terms make both "part of these terms", so the same clause governs them.
 */
export const LEGAL_EXPEDITED_REASONS = ['law', 'error'] as const;
/**
 * Whether every version of `document` is material, so its publish always emails (AECI-1977,
 * ruling 62). The Vendor Terms and the Managed Plan Agreement promise the change email for
 * every new version, with no material threshold, and the two policies are part of the Vendor
 * Terms (AECI-1969). Only the Terms of Service and the Privacy Policy, which promise the
 * email for a material change only, ask the question.
 */
export function legalDocumentAlwaysMaterial(document: string): boolean {
  return isLegalCompanyNoticeDocument(document);
}

/**
 * Whether every version of `document` needs acceptance (AECI-2431, ruling 91). The Managed Plan
 * Agreement asks monthly customers to accept every new version in the portal before their next
 * charge, and every version of it is material (ruling 62), so the card does not ask and the API
 * refuses `requires_acceptance: false`. The Vendor Terms keep the operator's choice: only a
 * rights-reducing change needs acceptance (ruling 25).
 */
export function legalDocumentAlwaysRequiresAcceptance(document: string): boolean {
  return document === 'managed_plan';
}

/** Whether `document` may take effect inside the window for a `law` or `error` reason. */
export function legalDocumentMayBeExpedited(document: string): boolean {
  return document === 'vendor_terms' || isLegalPolicyDocument(document);
}

export const LegalExpeditedReasonSchema = z.enum(LEGAL_EXPEDITED_REASONS);
export type LegalExpeditedReason = z.infer<typeof LegalExpeditedReasonSchema>;

/**
 * Why a version took effect less than 30 days after its publish WITHOUT being expedited
 * (AECI-2478, ruling 97), `legal_versions.short_window_reason`. `first_version`: no version
 * of the document had been published or dated before it (`legalPublishIsFirstVersion`), so
 * it owes no 30-day notice (counsel Q60). Its own column, never `expedited_reason`: a first
 * version is never called expedited. Set by the publish, only when the window was short.
 */
export const LEGAL_SHORT_WINDOW_REASONS = ['first_version'] as const;
export const LegalShortWindowReasonSchema = z.enum(LEGAL_SHORT_WINDOW_REASONS);
export type LegalShortWindowReason = z.infer<typeof LegalShortWindowReasonSchema>;

/**
 * Characters a bullet may not hold: every control character (`\p{Cc}`, which includes CR,
 * LF and tab), every format character (`\p{Cf}`: zero-width spaces and joiners, the bidi
 * overrides and isolates, the BOM) and the line and paragraph separators U+2028 and U+2029.
 * The summary is later rendered in emails and on a vendor screen, where any of these could
 * hide text, reorder it or break a line.
 */
export const LEGAL_SUMMARY_FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** Whether a bullet holds a character {@link LEGAL_SUMMARY_FORBIDDEN_CHARS} refuses. */
export function hasForbiddenSummaryChar(text: string): boolean {
  return LEGAL_SUMMARY_FORBIDDEN_CHARS.test(text);
}

/**
 * One bullet: trimmed, 1 to 300 characters (UTF-16 code units, as `String.length`
 * counts), one line of plain text. Stored and returned unescaped: every renderer escapes.
 */
export const LegalSummaryBulletSchema = z
  .string()
  .trim()
  .min(1)
  .max(LEGAL_SUMMARY_BULLET_MAX)
  .refine((s) => !hasForbiddenSummaryChar(s), {
    message:
      'A bullet is one line of plain text: no line breaks, control characters, invisible formatting characters or line separators',
  });

/** 1 to 10 bullets. The `/admin/legal` textarea validates with this same schema. */
export const LegalSummarySchema = z
  .array(LegalSummaryBulletSchema)
  .min(1)
  .max(LEGAL_SUMMARY_MAX_BULLETS);

/**
 * `POST /api/admin/legal-versions`. Strict.
 *
 * `material`: the change is summarised and noticed. `requires_acceptance`: an owner seat
 * must accept before the version applies to its company (Vendor Terms: a change to
 * liability, indemnity, disputes or the content license; Managed Plan Agreement: a
 * material change monthly customers click to accept), or for the Terms of Service, the
 * version applies to an account only once its holder ticks the box shown at their next
 * sign-in, never on continued use (a change that reduces a reader's rights, AECI-1637,
 * ruling 53). Both are the operator's call at publish,
 * and `requires_acceptance` needs `material`. A Privacy Policy version never takes
 * `requires_acceptance` (ruling 4 of 2026-11-13), and only a Vendor Terms version may
 * be expedited. Since AECI-1969 (ruling 54) a Listing Accuracy Policy or Review Guidelines
 * version publishes too: always `material`, never `requires_acceptance`, and it may be
 * expedited as a Vendor Terms version may, because the Vendor Terms incorporate it. Since
 * AECI-1977 (ruling 62) a Vendor Terms or Managed Plan Agreement version is always
 * `material` as well: both change clauses promise the email for every version. Since AECI-2431
 * (ruling 91) a Managed Plan Agreement version always takes `requires_acceptance` too: its
 * change clause asks monthly customers to accept every new version before their next charge.
 */
export const PublishLegalVersionRequestSchema = z
  .object({
    document: LegalPublishableDocumentSchema,
    version: z.string().trim().min(1).max(20),
    material: z.boolean(),
    requires_acceptance: z.boolean(),
    summary: LegalSummarySchema,
    /** Vendor Terms and the two policies only (AECI-1969). Absent or null otherwise. */
    expedited_reason: LegalExpeditedReasonSchema.nullable().optional(),
  })
  .strict()
  .refine((v) => v.material || !v.requires_acceptance, {
    message: 'A change that needs acceptance is a material change',
    path: ['requires_acceptance'],
  })
  .refine((v) => v.document !== 'privacy' || !v.requires_acceptance, {
    message: 'A Privacy Policy version never needs acceptance',
    path: ['requires_acceptance'],
  })
  .refine((v) => legalDocumentMayBeExpedited(v.document) || !v.expedited_reason, {
    message:
      'Only a Vendor Terms, Listing Accuracy Policy or Review Guidelines version may be expedited',
    path: ['expedited_reason'],
  })
  // AECI-1969 (ruling 54) and AECI-1977 (ruling 62): every version of a document whose
  // change clause promises the email for every change is material, so it is always emailed.
  .refine((v) => !legalDocumentAlwaysMaterial(v.document) || v.material, {
    message:
      'Every version of this document is emailed to the affected companies, so it is always a material change',
    path: ['material'],
  })
  .refine((v) => !isLegalPolicyDocument(v.document) || !v.requires_acceptance, {
    message: 'A policy version never needs acceptance',
    path: ['requires_acceptance'],
  })
  // AECI-2431 (ruling 91): the Managed Plan Agreement asks monthly customers to accept every
  // new version, so no version of it may be published without the acceptance flag.
  .refine((v) => !legalDocumentAlwaysRequiresAcceptance(v.document) || v.requires_acceptance, {
    message: 'Every Managed Plan Agreement version needs acceptance from customers who pay monthly',
    path: ['requires_acceptance'],
  });
export type PublishLegalVersionRequest = z.infer<typeof PublishLegalVersionRequestSchema>;

/** One `legal_versions` row as the API returns it. */
export const LegalVersionSchema = z.object({
  id: z.string(),
  document: LegalPublishableDocumentSchema,
  version: z.string(),
  /** ISO timestamp, 12:00 UTC of the effective day. */
  effective_at: z.string(),
  material: z.boolean(),
  requires_acceptance: z.boolean(),
  summary: z.array(z.string()),
  expedited_reason: LegalExpeditedReasonSchema.nullable(),
  /**
   * AECI-2478: `first_version` when a document's first version was published less than 30
   * days before its moment. Null when the full 30 days were given, or when the version was
   * expedited (`expedited_reason`). Never set together with `expedited_reason`.
   */
  short_window_reason: LegalShortWindowReasonSchema.nullable(),
  pdf_key: z.string(),
  pdf_sha256: z.string(),
  pdf_bytes: z.number().int().nonnegative(),
  published_by: z.string(),
  published_at: z.string(),
  /**
   * The change-notice fan-out (AECI-1620), as the last publish or re-send left it:
   *
   *   - both null: no fan-out recorded. A non-material version never has one. A material
   *     one is still queuing, or its outcome write failed: send it again.
   *   - `notice_enqueued_at` set: every affected company was queued at that time, and
   *     `notice_vendor_count` is how many (0 when there was no one to notify). For a
   *     Terms of Service or Privacy Policy row (AECI-1637) the count is of ACCOUNTS, not
   *     companies: the field keeps its name.
   *   - `notice_enqueued_at` null and `notice_vendor_count` set: the fan-out did NOT
   *     finish. The count is the companies queued before the audience read or a queue
   *     send failed (0 when nothing was queued). Send it again.
   */
  notice_enqueued_at: z.string().nullable(),
  notice_vendor_count: z.number().int().nonnegative().nullable(),
});
export type LegalVersion = z.infer<typeof LegalVersionSchema>;

/** `POST /api/admin/legal-versions` → 201. */
export const PublishLegalVersionResponseSchema = z.object({
  legal_version: LegalVersionSchema,
});
export type PublishLegalVersionResponse = z.infer<typeof PublishLegalVersionResponseSchema>;

/**
 * The change notice's addresses for one version (AECI-1620), each counted once, by the
 * outcome of its latest `notification_sends` row for that version. An address that failed
 * and then went counts as `sent` only, so no count grows on a retry. `duplicate` rows (a
 * re-send that found the address already reached) are ignored.
 */
export const LegalNoticeSendCountsSchema = z.object({
  sent: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  /** Timed out or threw: the mail may have gone. The key stays held, so no retry. */
  unknown: z.number().int().nonnegative(),
  /** The tier delivery policy held it (an outside address off production). */
  suppressed: z.number().int().nonnegative(),
  /** No Resend key or sender on the tier. */
  skipped: z.number().int().nonnegative(),
});
export type LegalNoticeSendCounts = z.infer<typeof LegalNoticeSendCountsSchema>;

/**
 * `legal_notice_deliveries.status` (AECI-1620, `DATABASE_SCHEMA.md` §8.6j): where one
 * company's notice stands. `queued` until the consumer finishes it; `delivered` when every
 * recipient was sent or already sent; then three ways it was not reached:
 * `no_recipients` (no seat or billing address to send to), `dropped` (the last retry
 * failed, or it could not be queued) and `expired` (still queued when the version took
 * effect, so it was never sent).
 */
export const LEGAL_NOTICE_DELIVERY_STATUSES = [
  'queued',
  'delivered',
  'no_recipients',
  'dropped',
  'expired',
] as const;
export const LegalNoticeDeliveryStatusSchema = z.enum(LEGAL_NOTICE_DELIVERY_STATUSES);
export type LegalNoticeDeliveryStatus = z.infer<typeof LegalNoticeDeliveryStatusSchema>;

/** `legal_notice_deliveries.last_reason`: why the last attempt did not deliver. */
export const LEGAL_NOTICE_DELIVERY_REASONS = [
  'enqueue_failed',
  'send_failed',
  'email_not_configured',
  'pdf_refused',
  'no_site_url',
  'seats_unavailable',
  'read_failed',
  'in_effect',
  // On a `delivered` row: delivered, but an address is worth checking.
  'outcome_unknown',
  'held_by_tier',
] as const;
export const LegalNoticeDeliveryReasonSchema = z.enum(LEGAL_NOTICE_DELIVERY_REASONS);
export type LegalNoticeDeliveryReason = z.infer<typeof LegalNoticeDeliveryReasonSchema>;

/**
 * One company the notice did not reach, for the list on `/admin/legal`. On a Terms of
 * Service or Privacy Policy version (AECI-1637) each entry is one ACCOUNT instead:
 * `vendor_id` holds the `profiles.id`, and `name` and `slug` are null.
 */
export const LegalNoticeNotReachedSchema = z.object({
  vendor_id: z.string(),
  /** `vendors.company_name`; null when the company row is gone, and on an account entry. */
  name: z.string().nullable(),
  slug: z.string().nullable(),
  status: z.enum(['no_recipients', 'dropped', 'expired']),
  reason: LegalNoticeDeliveryReasonSchema.nullable(),
});
export type LegalNoticeNotReached = z.infer<typeof LegalNoticeNotReachedSchema>;

/** The per-company delivery record of one version, summarised. Per account on a Terms of
 *  Service or Privacy Policy version (`legal_notice_reader_deliveries`, AECI-1637). */
export const LegalNoticeDeliveriesSchema = z.object({
  /** Companies with a delivery row: every company any fan-out tried to queue. */
  total: z.number().int().nonnegative(),
  delivered: z.number().int().nonnegative(),
  /** Still `queued` before the effective moment. 0 once it passes. */
  pending: z.number().int().nonnegative(),
  /** `no_recipients` + `dropped` + `expired`, plus every row still `queued` once the version is in effect. */
  not_reached: z.number().int().nonnegative(),
  /** The first 100 not reached, by company name. */
  not_reached_companies: z.array(LegalNoticeNotReachedSchema),
  /** `delivered` with an address to check: an unknown outcome, or held by the tier's rules. */
  delivered_to_check: z.number().int().nonnegative(),
  delivered_to_check_companies: z.array(
    z.object({
      vendor_id: z.string(),
      name: z.string().nullable(),
      slug: z.string().nullable(),
      reason: z.enum(['outcome_unknown', 'held_by_tier']),
    }),
  ),
  /**
   * Before the effective moment only: companies still `queued` with no update for two hours,
   * longer than the retries explain. Their message is likely gone. First 100, by name.
   */
  stale_companies: z.array(
    z.object({
      vendor_id: z.string(),
      name: z.string().nullable(),
      slug: z.string().nullable(),
      /** ISO: the row's last update. */
      queued_since: z.string(),
    }),
  ),
});
export type LegalNoticeDeliveries = z.infer<typeof LegalNoticeDeliveriesSchema>;

/** `POST /api/admin/legal-versions/:id/notice` → 200. The request has no body. */
export const ResendLegalNoticeResponseSchema = z.object({
  legal_version: LegalVersionSchema,
});
export type ResendLegalNoticeResponse = z.infer<typeof ResendLegalNoticeResponseSchema>;

/** One upcoming entry on `/admin/legal`, with its published row when there is one. */
export const AdminLegalUpcomingEntrySchema = z.object({
  document: LegalPublishableDocumentSchema,
  version: z.string(),
  /** `YYYY-MM-DD`, from the upcoming map. */
  effective_on: z.string(),
  /** ISO timestamp of the effective moment, 12:00 UTC of `effective_on`. */
  effective_at: z.string(),
  /** The current version it replaces. */
  current_version: z.string(),
  /**
   * AECI-2478: publishing this version would publish the document's first version
   * (`legalPublishIsFirstVersion`), so it needs only a future effective moment, not 30 days.
   * Once the entry is published this stays as it was decided for the row: it is read with
   * the row's own version excluded.
   */
  first_version: z.boolean(),
  published: LegalVersionSchema.nullable(),
  /** The notice's addresses by their latest outcome. Null when nothing is published. */
  notice_sends: LegalNoticeSendCountsSchema.nullable(),
  /** The per-company delivery record. Null when nothing is published. */
  notice_deliveries: LegalNoticeDeliveriesSchema.nullable(),
});
export type AdminLegalUpcomingEntry = z.infer<typeof AdminLegalUpcomingEntrySchema>;

/** `GET /api/admin/legal-versions`. One entry per document with an upcoming version. */
export const AdminLegalVersionsResponseSchema = z.object({
  /** `LEGAL_PUBLISH_ENABLED === "true"` on this tier. Off, every POST is a 409. */
  publish_enabled: z.boolean(),
  upcoming: z.array(AdminLegalUpcomingEntrySchema),
});
export type AdminLegalVersionsResponse = z.infer<typeof AdminLegalVersionsResponseSchema>;

/**
 * One published version as the public read reports it (AECI-1689): the document, the
 * version and its effective moment, nothing else. Only a version whose moment has come is
 * listed, so the read says nothing the legal page itself does not.
 */
export const LegalPublishedVersionSchema = z.object({
  document: LegalPublishableDocumentSchema,
  version: z.string(),
  /** ISO timestamp of the effective moment, 12:00 UTC of the effective day. */
  effective_at: z.string(),
});
export type LegalPublishedVersion = z.infer<typeof LegalPublishedVersionSchema>;

/**
 * `GET /api/legal/published` (AECI-1689). Public and a read: no auth, no rate limit,
 * `Cache-Control: no-store`. The legal pages and the claim box ask it which upcoming
 * agreement, Terms of Service or Privacy Policy version has been published, so they agree with the API on the version in
 * force (`legalVersionsInForce`). `now` is the API's clock, so a browser deciding on an
 * in-app navigation never reads its own clock.
 */
export const LegalPublishedResponseSchema = z.object({
  /** ISO timestamp: the API Worker's clock at the read. */
  now: z.string(),
  published: z.array(LegalPublishedVersionSchema),
});
export type LegalPublishedResponse = z.infer<typeof LegalPublishedResponseSchema>;
