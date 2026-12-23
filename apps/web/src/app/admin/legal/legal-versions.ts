import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  BrnDialog,
  BrnDialogContent,
  BrnDialogDescription,
  BrnDialogTitle,
} from '@spartan-ng/brain/dialog';

import {
  LEGAL_SUMMARY_BULLET_MAX,
  LEGAL_SUMMARY_MAX_BULLETS,
  LegalSummarySchema,
  hasForbiddenSummaryChar,
  isLegalPolicyDocument,
  isLegalReaderDocument,
  legalDocumentAlwaysMaterial,
  legalDocumentAlwaysRequiresAcceptance,
  legalDocumentMayBeExpedited,
  legalVersionPagePath,
  type AdminLegalUpcomingEntry,
  type AdminLegalVersionsResponse,
  type LegalPublishableDocument,
  type LegalExpeditedReason,
  type LegalNoticeNotReached,
  type LegalVersion,
} from '@aeci/shared';

import { AecSelect, type AecSelectOption } from '../../shared/aec-select/aec-select';
import { AdminLegalAcceptanceStatus } from './legal-acceptance-status';
import { AdminLitigationHolds } from './litigation-holds';
import { AdminLegalApi } from './admin-legal-api';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { AecButton } from '../../shared/button/button';
import { Chip, type ConsoleChipTone } from '../../shared/chip/chip';
import { FIELD_LABEL_CLASS } from '../../shared/form-field/form-field-classes';
import { CONSOLE_LABEL_CLASS } from '../console/console-table';
import { adminStatusTone, type AdminStatusKey } from '../console/status-tones';
import { LEGAL_CLASSES } from './legal-classes';

/** A Yes/No answer. `null` until the operator picks one: neither question has a default. */
export type Answer = 'yes' | 'no' | null;

/** One entry's unsaved form. */
export interface LegalDraft {
  material: Answer;
  acceptance: Answer;
  summary: string;
  /** Has the summary field lost focus once? Its error shows from then on. */
  summaryTouched: boolean;
  expedited: LegalExpeditedReason | null;
}

const EMPTY_DRAFT: LegalDraft = {
  material: null,
  acceptance: null,
  summary: '',
  summaryTouched: false,
  expedited: null,
};

/** The bullets a summary textarea holds: one per non-blank line, trimmed. */
export function summaryBullets(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Why a summary cannot be published, or null when it can. Validity is decided by
 * `LegalSummarySchema`, the schema the API parses with, so the page and the server never
 * disagree. The sentence says which rule failed.
 */
export function summaryProblem(bullets: readonly string[]): string | null {
  if (LegalSummarySchema.safeParse(bullets).success) return null;
  if (bullets.length === 0) {
    return $localize`:@@admin.legal.summary.empty:Write at least one line.`;
  }
  if (bullets.length > LEGAL_SUMMARY_MAX_BULLETS) {
    const max = LEGAL_SUMMARY_MAX_BULLETS;
    return $localize`:@@admin.legal.summary.tooMany:Use at most ${max}:MAX: lines.`;
  }
  const long = bullets.findIndex((b) => b.length > LEGAL_SUMMARY_BULLET_MAX);
  if (long >= 0) {
    const n = long + 1;
    const max = LEGAL_SUMMARY_BULLET_MAX;
    return $localize`:@@admin.legal.summary.tooLong:Line ${n}:N: is longer than ${max}:MAX: characters.`;
  }
  const hidden = bullets.findIndex((b) => hasForbiddenSummaryChar(b));
  if (hidden >= 0) {
    const n = hidden + 1;
    return $localize`:@@admin.legal.summary.hiddenChar:Line ${n}:N: contains a hidden or control character, such as a tab, a zero-width space or a text-direction mark. Retype the line as plain text.`;
  }
  return $localize`:@@admin.legal.summary.invalid:Check the summary. Each line must be plain text.`;
}

/**
 * Where a published version's change notice stands (AECI-1620), read from the two outcome
 * columns as `LegalVersionSchema` documents them:
 *
 *   - `none`: not a material change, so it has no notice.
 *   - `queued`: every affected company was queued.
 *   - `incomplete`: the fan-out stopped part way; `notice_vendor_count` were queued.
 *   - `unrecorded`: no outcome yet. Still queuing, or the outcome write failed.
 */
export type NoticeState = 'none' | 'queued' | 'incomplete' | 'unrecorded';

export function noticeState(
  p: Pick<LegalVersion, 'material' | 'notice_enqueued_at' | 'notice_vendor_count'>,
): NoticeState {
  if (!p.material) return 'none';
  if (p.notice_enqueued_at) return 'queued';
  return p.notice_vendor_count === null ? 'unrecorded' : 'incomplete';
}

/** Why one company (or, on a Terms or Privacy version, one account) was not reached, in
 *  plain words (AECI-1620, AECI-1637). */
export function notReachedReason(
  co: Pick<LegalNoticeNotReached, 'status' | 'reason'>,
  reader = false,
): string {
  if (co.status === 'no_recipients') {
    return reader
      ? $localize`:@@admin.legal.notReached.noAccountEmail:The account has no email address to send to.`
      : $localize`:@@admin.legal.notReached.noRecipients:No seat or billing email to send to.`;
  }
  if (co.status === 'expired' || co.reason === 'in_effect') {
    return $localize`:@@admin.legal.notReached.inEffect:Still waiting when the version took effect, so it was not sent.`;
  }
  switch (co.reason) {
    case 'enqueue_failed':
      return $localize`:@@admin.legal.notReached.enqueue:It could not be added to the send queue.`;
    case 'send_failed':
      return $localize`:@@admin.legal.notReached.sendFailed:The email service refused one or more of its addresses.`;
    case 'email_not_configured':
      return $localize`:@@admin.legal.notReached.emailOff:Email sending is not set up on this tier.`;
    case 'pdf_refused':
      return $localize`:@@admin.legal.notReached.pdf:The stored PDF did not match the published copy.`;
    case 'no_site_url':
      return $localize`:@@admin.legal.notReached.siteUrl:The site address is not set, so the link could not be built.`;
    case 'seats_unavailable':
      return reader
        ? $localize`:@@admin.legal.notReached.accountEmail:The account email address could not be read.`
        : $localize`:@@admin.legal.notReached.seats:The seat email addresses could not be read.`;
    case 'read_failed':
      return $localize`:@@admin.legal.notReached.read:A database or service read failed.`;
  }
  return $localize`:@@admin.legal.notReached.unknown:It was not sent.`;
}

/** A byte count, in the largest unit that keeps it readable. */
export function humanBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const n = (bytes / (1024 * 1024)).toFixed(1);
    return $localize`:@@admin.legal.size.mb:${n}:N: MB`;
  }
  if (bytes >= 1024) {
    const n = Math.round(bytes / 1024);
    return $localize`:@@admin.legal.size.kb:${n}:N: KB`;
  }
  if (bytes === 1) return $localize`:@@admin.legal.size.oneByte:1 byte`;
  return $localize`:@@admin.legal.size.bytes:${bytes}:N: bytes`;
}

/**
 * `/admin/legal` (AECI-1688). Source of truth: `docs/ADMIN_PANEL_SPEC.md` §5.22 and
 * `STAGE_1_SPEC.md` §27.5.
 *
 * One card per version in `LEGAL_AGREEMENT_UPCOMING_VERSIONS` and (AECI-1637)
 * `LEGAL_READER_UPCOMING_VERSIONS`. An unpublished card holds the form: two Yes/No
 * questions with no default, the summary lines and, for the Vendor Terms only, the
 * expedited reason. The Privacy Policy card asks only the first question: the API refuses
 * `requires_acceptance` for it. The Managed Plan Agreement card asks neither (AECI-2431,
 * ruling 91): every version is material and needs acceptance, so it says so and sends both.
 * A Terms of Service or Privacy Policy notice goes to accounts, so its counts say "accounts" where an agreement's say "companies". Publish stays off until both questions are answered
 * and the summary is valid. "Needs acceptance: Yes" can only be picked once "material"
 * is Yes. A published card shows what was recorded. The effective date is read-only: it
 * comes from the upcoming map. The text itself is not edited here.
 *
 * A published material card also shows its change notice (AECI-1620): whether it was
 * queued and when, for how many companies, the sent and failed counts from
 * `notification_sends`, and "Send the notice again" with its own confirmation, under the
 * same dialog rules as the publish.
 *
 * ─── Why it confirms ─────────────────────────────────────────────────────────
 * A publish cannot be undone, so it goes through a dialog that says, in plain words,
 * what each answer will cause. The dialog opens from the click handler, never from an
 * `effect()` (`email-switches.ts` documents the rule). While the request is in flight it
 * cannot be closed (`disableClose`: Escape, the backdrop and Cancel all refused). A
 * failure shows in the dialog and on the card, and the card's copy is an alert.
 *
 * Rendered in the `AdminShell` layout's outlet; the parent's `adminSummaryResolver` is the
 * gate. The frame paints during SSR and the data loads in `afterNextRender`.
 */
@Component({
  selector: 'aec-admin-legal-versions',
  imports: [
    AecButton,
    AecFormSubmit,
    AdminLegalAcceptanceStatus,
    AdminLitigationHolds,
    AecSelect,
    BrnDialog,
    BrnDialogContent,
    BrnDialogDescription,
    BrnDialogTitle,
    Chip,
    DatePipe,
    RouterLink,
  ],
  templateUrl: './legal-versions.html',
})
export class AdminLegalVersions {
  private readonly api = inject(AdminLegalApi);
  private readonly injector = inject(Injector);

  protected readonly c = LEGAL_CLASSES;
  /** A field's label or a radio group's legend: the Label role. */
  protected readonly labelClass = FIELD_LABEL_CLASS;
  /** A term in a card's facts, and a small label over a list. */
  protected readonly dtClass = CONSOLE_LABEL_CLASS;
  protected readonly smallLabelClass = CONSOLE_LABEL_CLASS;
  /** The card's state chip. The words carry the state; the tone never decides anything. */
  protected readonly tone = (
    key: Extract<AdminStatusKey, 'published' | 'notPublished'>,
  ): ConsoleChipTone => adminStatusTone(key);

  protected readonly data = signal<AdminLegalVersionsResponse | null>(null);
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly liveMessage = signal('');

  /** Unsaved form state, per document. */
  protected readonly drafts = signal<Partial<Record<LegalPublishableDocument, LegalDraft>>>({});
  /** The last failed publish, per document, shown on the card outside the dialog. */
  protected readonly cardErrors = signal<Partial<Record<LegalPublishableDocument, string>>>({});

  /** The entry the open dialog acts on. */
  protected readonly pending = signal<AdminLegalUpcomingEntry | null>(null);
  /** What the open dialog confirms: the publish, or a notice re-send (AECI-1620). */
  protected readonly dialogMode = signal<'publish' | 'resend'>('publish');
  protected readonly submitting = signal(false);
  protected readonly failedMessage = signal('');
  /** After a publish: the card whose heading takes focus once the dialog has closed. */
  private focusAfterClose: LegalPublishableDocument | null = null;

  private readonly dialog = viewChild(BrnDialog);

  protected readonly publishEnabled = computed(() => this.data()?.publish_enabled ?? false);
  protected readonly maxBullets = LEGAL_SUMMARY_MAX_BULLETS;
  protected readonly maxBulletLength = LEGAL_SUMMARY_BULLET_MAX;

  protected readonly expeditedOptions: readonly AecSelectOption[] = [
    { value: null, label: $localize`:@@admin.legal.expedited.none:None` },
    { value: 'law', label: $localize`:@@admin.legal.expedited.law:The law requires the change` },
    { value: 'error', label: $localize`:@@admin.legal.expedited.error:It corrects an error` },
  ];

  constructor() {
    afterNextRender(() => {
      void this.load();
    });
  }

  protected refresh(): void {
    void this.load();
  }

  // ── The form ───────────────────────────────────────────────────────────────

  protected draft(document: LegalPublishableDocument): LegalDraft {
    return this.drafts()[document] ?? EMPTY_DRAFT;
  }

  protected bullets(document: LegalPublishableDocument): string[] {
    return summaryBullets(this.draft(document).summary);
  }

  /** The summary's error, once the field was left or holds text. */
  protected summaryError(document: LegalPublishableDocument): string | null {
    const d = this.draft(document);
    if (!d.summaryTouched && d.summary.trim() === '') return null;
    return summaryProblem(this.bullets(document));
  }

  /** Both questions answered (the Privacy Policy asks only the first), a valid summary, and
   *  publishing on for the tier. */
  protected canPublish(document: LegalPublishableDocument): boolean {
    const d = this.draft(document);
    const material = this.materialOf(document);
    return (
      this.publishEnabled() &&
      material !== null &&
      (!this.asksAcceptance(document) || d.acceptance !== null) &&
      !(material === 'no' && d.acceptance === 'yes') &&
      summaryProblem(summaryBullets(d.summary)) === null
    );
  }

  /**
   * The material answer. Only the Terms of Service and the Privacy Policy ask the question.
   * Every version of the two agreements (AECI-1977, ruling 62) and of the two policies
   * (AECI-1969, ruling 54) is material, because each one is emailed to the affected companies.
   */
  protected materialOf(document: LegalPublishableDocument): Answer {
    return this.asksMaterial(document) ? this.draft(document).material : 'yes';
  }

  /** Whether the card asks "Is this a material change?": the two reader documents only. */
  protected asksMaterial(document: LegalPublishableDocument): boolean {
    return !legalDocumentAlwaysMaterial(document);
  }

  protected onMaterial(document: LegalPublishableDocument, answer: 'yes' | 'no'): void {
    const d = this.draft(document);
    // "Needs acceptance: Yes" is only allowed on a material change. Taking material
    // back to No clears that answer, so the operator answers it again.
    const acceptance = answer === 'no' && d.acceptance === 'yes' ? null : d.acceptance;
    this.patch(document, { material: answer, acceptance });
  }

  protected onAcceptance(document: LegalPublishableDocument, answer: 'yes' | 'no'): void {
    if (answer === 'yes' && this.materialOf(document) !== 'yes') return;
    this.patch(document, { acceptance: answer });
  }

  protected onSummary(document: LegalPublishableDocument, event: Event): void {
    this.patch(document, { summary: (event.target as HTMLTextAreaElement).value });
  }

  protected onSummaryBlur(document: LegalPublishableDocument): void {
    this.patch(document, { summaryTouched: true });
  }

  protected onExpedited(document: LegalPublishableDocument, value: string | null): void {
    this.patch(document, { expedited: (value as LegalExpeditedReason | null) ?? null });
  }

  // ── The dialog ─────────────────────────────────────────────────────────────

  /** Open the confirmation. Called from a click handler only, never from an effect. */
  protected openPublish(entry: AdminLegalUpcomingEntry): void {
    if (!this.canPublish(entry.document)) return;
    this.failedMessage.set('');
    this.dialogMode.set('publish');
    this.pending.set(entry);
    this.dialog()?.open();
  }

  /** A published material version whose notice can go again: on, and not yet in effect. */
  protected canResend(entry: AdminLegalUpcomingEntry): boolean {
    const p = entry.published;
    return this.publishEnabled() && !!p?.material && !this.inEffect(entry);
  }

  /**
   * AECI-1689: the version was published with one effective moment and the upcoming entry
   * now names another. Such a row is in force nowhere (`legalPublishedRowMismatched`).
   */
  protected dateMoved(entry: AdminLegalUpcomingEntry): boolean {
    const p = entry.published;
    return (
      !!p &&
      entry.effective_at !== '' &&
      Date.parse(p.effective_at) !== Date.parse(entry.effective_at)
    );
  }

  /** The published version's effective moment has passed: no notice can go any more. */
  protected inEffect(entry: AdminLegalUpcomingEntry): boolean {
    const p = entry.published;
    return !!p && Date.parse(p.effective_at) <= Date.now();
  }

  /** Open the re-send confirmation. From a click handler only. */
  protected openResend(entry: AdminLegalUpcomingEntry): void {
    if (!this.canResend(entry)) return;
    this.failedMessage.set('');
    this.dialogMode.set('resend');
    this.pending.set(entry);
    this.dialog()?.open();
  }

  protected async confirmResend(): Promise<void> {
    const entry = this.pending();
    const id = entry?.published?.id;
    if (!entry || !id || this.submitting()) return;
    this.submitting.set(true);
    this.failedMessage.set('');
    this.cardErrors.update((e) => ({ ...e, [entry.document]: undefined }));
    try {
      await this.api.resendNotice(id);
      this.focusAfterClose = entry.document;
      const title = this.documentTitle(entry.document);
      const version = entry.version;
      this.liveMessage.set(
        $localize`:@@admin.legal.announce.resent:The notice for version ${version}:VERSION: of the ${title}:TITLE: is queued again.`,
      );
      await this.load();
      this.submitting.set(false);
      afterNextRender(() => this.dialog()?.close(), { injector: this.injector });
    } catch (err) {
      const message = messageForError(err);
      this.submitting.set(false);
      this.failedMessage.set(message);
      this.cardErrors.update((e) => ({ ...e, [entry.document]: message }));
      // A 503 recorded the partial outcome, and a 409 or 422 may mean the row moved.
      if (err instanceof HttpErrorResponse && [409, 422, 503].includes(err.status)) {
        void this.load();
      }
    }
  }

  protected noticeState(entry: AdminLegalUpcomingEntry): NoticeState {
    return entry.published ? noticeState(entry.published) : 'none';
  }

  /** Cancel. Refused while the request is in flight. */
  protected cancelPublish(): void {
    if (this.submitting()) return;
    this.dialog()?.close();
  }

  /** The dialog closed: Cancel, Escape, the backdrop, or after a publish. */
  protected onDialogClosed(): void {
    this.pending.set(null);
    this.failedMessage.set('');
    const document = this.focusAfterClose;
    this.focusAfterClose = null;
    if (!document) return;
    // The dialog has just restored focus to the Publish button, which the published
    // card no longer has. Move it to the card heading once the card has re-rendered.
    afterNextRender(
      () => {
        globalThis.document?.getElementById(this.headingId(document))?.focus();
      },
      { injector: this.injector },
    );
  }

  protected async confirmPublish(): Promise<void> {
    const entry = this.pending();
    if (!entry || this.submitting()) return;
    const d = this.draft(entry.document);
    this.submitting.set(true);
    this.failedMessage.set('');
    this.cardErrors.update((e) => ({ ...e, [entry.document]: undefined }));
    try {
      await this.api.publish({
        document: entry.document,
        version: entry.version,
        material: this.materialOf(entry.document) === 'yes',
        requires_acceptance:
          this.alwaysNeedsAcceptance(entry.document) ||
          (this.asksAcceptance(entry.document) && d.acceptance === 'yes'),
        summary: summaryBullets(d.summary),
        // AECI-2478: a first version is never expedited, so its publish sends no reason.
        ...(this.mayExpedite(entry.document) && !entry.first_version
          ? { expedited_reason: d.expedited }
          : {}),
      });
      this.focusAfterClose = entry.document;
      const title = this.documentTitle(entry.document);
      const version = entry.version;
      this.liveMessage.set(
        $localize`:@@admin.legal.announce.published:Version ${version}:VERSION: of the ${title}:TITLE: is published.`,
      );
      // Stay "submitting" through the reload, so the confirm button cannot send the same
      // publish twice while the list catches up.
      await this.load();
      this.submitting.set(false);
      // `disableClose` reaches the open dialog through an effect, so a close issued now
      // would still be refused. Close after the render that lifts it.
      afterNextRender(() => this.dialog()?.close(), { injector: this.injector });
    } catch (err) {
      const message = messageForError(err);
      this.submitting.set(false);
      this.failedMessage.set(message);
      this.cardErrors.update((e) => ({ ...e, [entry.document]: message }));
      if (err instanceof HttpErrorResponse && err.status === 409) void this.load();
    }
  }

  // ── View helpers ───────────────────────────────────────────────────────────

  protected headingId(document: LegalPublishableDocument): string {
    return `admin-legal-${document}-heading`;
  }

  protected documentTitle(document: LegalPublishableDocument): string {
    switch (document) {
      case 'vendor_terms':
        return $localize`:@@admin.legal.doc.vendorTerms:Vendor Terms`;
      case 'managed_plan':
        return $localize`:@@admin.legal.doc.managedPlan:Managed Plan Agreement`;
      // AECI-1637: the reader documents publish here too.
      case 'terms':
        return $localize`:@@admin.legal.doc.terms:Terms of Service`;
      case 'privacy':
        return $localize`:@@admin.legal.doc.privacy:Privacy Policy`;
      // AECI-1969: the two policies the Vendor Terms incorporate.
      case 'listing_accuracy':
        return $localize`:@@admin.legal.doc.listingAccuracy:Listing Accuracy Policy`;
      case 'review_guidelines':
        return $localize`:@@admin.legal.doc.reviewGuidelines:Review Guidelines`;
    }
  }

  /** `/legal/<slug>/v<version>`, the version's own page. */
  protected versionPath(entry: AdminLegalUpcomingEntry): string {
    return legalVersionPagePath(entry.document, entry.version);
  }

  protected expeditedLabel(reason: LegalExpeditedReason | null): string {
    return this.expeditedOptions.find((o) => o.value === reason)?.label ?? '';
  }

  protected humanBytes(bytes: number): string {
    return humanBytes(bytes);
  }

  /** A Terms of Service or Privacy Policy card: its notice goes to accounts (AECI-1637). */
  protected isReader(document: LegalPublishableDocument): boolean {
    return isLegalReaderDocument(document);
  }

  /** The acceptance question applies to the Vendor Terms and the Terms of Service only. The
   *  Privacy Policy (ruling 4) and the two policies (AECI-1969) are never accepted, and every
   *  Managed Plan Agreement version needs acceptance (AECI-2431, ruling 91). */
  protected asksAcceptance(document: LegalPublishableDocument): boolean {
    return (
      document !== 'privacy' && !this.isPolicy(document) && !this.alwaysNeedsAcceptance(document)
    );
  }

  /** Every version needs acceptance, so the card says so instead of asking: the Managed Plan
   *  Agreement (AECI-2431, ruling 91). */
  protected alwaysNeedsAcceptance(document: LegalPublishableDocument): boolean {
    return legalDocumentAlwaysRequiresAcceptance(document);
  }

  /** A Listing Accuracy Policy or Review Guidelines card (AECI-1969, ruling 54). */
  protected isPolicy(document: LegalPublishableDocument): boolean {
    return isLegalPolicyDocument(document);
  }

  /** The Vendor Terms and the two policies they incorporate may be expedited. */
  protected mayExpedite(document: LegalPublishableDocument): boolean {
    return legalDocumentMayBeExpedited(document);
  }

  /** The expedited select's id prefix. The Vendor Terms keep the original one. */
  protected expeditedId(document: LegalPublishableDocument): string {
    return document === 'vendor_terms'
      ? 'admin-legal-expedited'
      : `admin-legal-${document}-expedited`;
  }

  /** Why a delivered company is worth checking, in plain words. */
  protected checkReason(reason: 'outcome_unknown' | 'held_by_tier'): string {
    return reason === 'outcome_unknown'
      ? $localize`:@@admin.legal.check.unknown:The email service did not confirm one of its addresses, so that email may not have arrived.`
      : $localize`:@@admin.legal.check.held:One of its addresses was held by this tier's email rules and got nothing.`;
  }

  /** A company not reached, by name; its id when the company row is gone. On a reader
   *  card the entry is an account, named by the start of its profile id. */
  protected companyName(
    co: Pick<LegalNoticeNotReached, 'name' | 'vendor_id'>,
    document: LegalPublishableDocument,
  ): string {
    if (this.isReader(document)) {
      const id = this.shortId(co.vendor_id);
      return $localize`:@@admin.legal.notice.accountName:Account ${id}:ID:`;
    }
    return co.name ?? co.vendor_id;
  }

  /** Why a company or account was not reached, in plain words. */
  protected notReachedReason(
    co: LegalNoticeNotReached,
    document: LegalPublishableDocument,
  ): string {
    return notReachedReason(co, this.isReader(document));
  }

  /** "1 company" / "N companies", or "1 account" / "N accounts" on a reader card. */
  protected audienceCount(document: LegalPublishableDocument, n: number): string {
    if (this.isReader(document)) {
      return n === 1
        ? $localize`:@@admin.legal.notice.oneAccount:1 account`
        : $localize`:@@admin.legal.notice.accounts:${n}:N: accounts`;
    }
    return n === 1
      ? $localize`:@@admin.legal.notice.oneCompany:1 company`
      : $localize`:@@admin.legal.notice.companies:${n}:N: companies`;
  }

  /** The first 12 characters of a hash, enough to compare by eye. */
  protected shortHash(hash: string): string {
    return hash.slice(0, 12);
  }

  /** The first 8 characters of an admin's profile id, for the "published by" link. */
  protected shortId(id: string): string {
    return id.slice(0, 8);
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private patch(document: LegalPublishableDocument, next: Partial<LegalDraft>): void {
    this.drafts.update((d) => ({ ...d, [document]: { ...(d[document] ?? EMPTY_DRAFT), ...next } }));
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    this.loadFailed.set(false);
    try {
      this.data.set(await this.api.list());
    } catch {
      this.loadFailed.set(true);
    } finally {
      this.loading.set(false);
    }
  }
}

/** The API error code, when the body carries one. */
function errorCode(err: HttpErrorResponse): string | null {
  const body = err.error as { error?: { code?: unknown } } | null;
  return typeof body?.error?.code === 'string' ? body.error.code : null;
}

/** A string field of the error's `details`, when the body carries one. */
function errorDetail(err: HttpErrorResponse, key: string): string | null {
  const body = err.error as { error?: { details?: Record<string, unknown> } } | null;
  const value = body?.error?.details?.[key];
  return typeof value === 'string' ? value : null;
}

/** Each failure the operator can act on gets its own sentence. */
function messageForError(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    switch (errorCode(err)) {
      case 'LEGAL_PUBLISH_DISABLED':
        return $localize`:@@admin.legal.error.disabled:Publishing is turned off on this tier. Nothing was recorded.`;
      case 'LEGAL_VERSION_EXISTS':
        return $localize`:@@admin.legal.error.exists:This version is already published. The page now shows what was recorded.`;
      case 'LEGAL_VERSION_NOT_UPCOMING':
        return $localize`:@@admin.legal.error.notUpcoming:This version is no longer listed as upcoming. Reload the page.`;
      case 'LEGAL_NOTICE_WINDOW':
        return errorDetail(err, 'reason') === 'passed'
          ? $localize`:@@admin.legal.error.windowPassed:This version's effective date has already passed. Move the effective date in the repository and deploy again. An expedited reason does not help.`
          : $localize`:@@admin.legal.error.window:This version takes effect less than 30 days from now, and it is not the document's first version. Move its effective date, or for the Vendor Terms or a policy they include give an expedited reason.`;
      case 'LEGAL_PDF_MISSING':
        return $localize`:@@admin.legal.error.pdf:No valid PDF is stored for this version. Run the legal PDF workflow for it, then publish again.`;
      case 'LEGAL_NOTICE_NOT_MATERIAL':
        return $localize`:@@admin.legal.error.notMaterial:This version is not a material change, so it has no notice to send.`;
      case 'LEGAL_NOTICE_TOO_LATE':
        return $localize`:@@admin.legal.error.tooLate:This version has already taken effect, so the notice can no longer be sent.`;
      case 'LEGAL_NOTICE_ENQUEUE_FAILED':
        return $localize`:@@admin.legal.error.enqueue:The notice was not queued for everyone. The card shows how far it got. Send it again.`;
      case 'NOT_FOUND':
        return $localize`:@@admin.legal.error.notFound:This version is no longer recorded. Reload the page.`;
    }
    if (err.status === 400) {
      return $localize`:@@admin.legal.error.invalid:The server refused the answers or the summary. Check them and try again.`;
    }
    if (err.status === 429) {
      return $localize`:@@admin.legal.error.rateLimited:Too many changes in a minute. Wait a moment and try again.`;
    }
    if (err.status === 401 || err.status === 403) {
      return $localize`:@@admin.legal.error.session:Your session may have expired. Sign in again and retry.`;
    }
  }
  return $localize`:@@admin.legal.error.failed:Something went wrong. Refresh the list to see whether the version was recorded.`;
}
