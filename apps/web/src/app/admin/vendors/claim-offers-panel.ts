import { HttpErrorResponse } from '@angular/common/http';
import { DOCUMENT, DatePipe } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import {
  CLAIM_OFFER_DAYS,
  type AdminClaimOffer,
  type AdminClaimOffersResponse,
  type ClaimOfferBasis,
  type ClaimOfferMode,
  type ClaimOfferState,
} from '@aeci/shared';

import { ClaimOffersApi } from './claim-offers-api';
import { AecButton } from '../../shared/button/button';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import {
  CHOICE_INPUT_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { CONSOLE_NEUTRAL_BOX_CLASS, CONSOLE_NOTICE_CLASS } from '../console/console-detail';
import { CONSOLE_CAPTION_CLASS, CONSOLE_TABLE } from '../console/console-table';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import {
  VENDOR_ACTIONS_CLASS,
  VENDOR_FIELD_CLASS,
  VENDOR_FORM_CLASS,
  VENDOR_INLINE_LINK_CLASS,
} from './vendor-console-classes';

/** What the section's one form dialog shows. */
type OfferDialog =
  | { readonly kind: 'make' }
  | { readonly kind: 'erase' }
  | { readonly kind: 'optout'; readonly offer: AdminClaimOffer };

/** The dialog's test id per form. */
const DIALOG_TEST_IDS: Record<OfferDialog['kind'], string> = {
  make: 'claim-offer-make-dialog',
  erase: 'claim-offer-erase-dialog',
  optout: 'claim-offer-optout-dialog',
};

/** A simple address check, so an obvious typo is caught before the request. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LABEL_MAX = 40;

/**
 * Claim offers on the vendor page (AECI-2428, ADR 0062, `ADMIN_PANEL_SPEC.md` §5.7).
 * An offer is a claim link for one email address at this company, for an invitation
 * email. The panel makes one, shows its link once, lists every offer with its state,
 * and cancels a live one. Counts per label are the measure: opens include mail
 * scanners, so the button press is the first step that counts.
 *
 * The console table, and a confirm in the row's detail row for Cancel offer, which
 * asks for nothing. "Make a claim offer", the erasure and "They replied no" ask for
 * entry, so they open in the section's one form dialog (AECI-2549, `DESIGN.md` "The
 * Detached-Form Rule"). The dialog cannot be dismissed while a request runs, a refused
 * write stays in it and focuses its message, and a success announces once it has
 * closed. A new offer's link shows on the page and takes focus then. No live region
 * of its own: `VendorDetail` announces.
 */
@Component({
  selector: 'aec-claim-offers-panel',
  imports: [AecButton, AecFormSubmit, AdminDialogBody, AdminFormDialog, DatePipe, RouterLink],
  templateUrl: './claim-offers-panel.html',
})
export class ClaimOffersPanel {
  private readonly api = inject(ClaimOffersApi);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();
  private readonly dlg = viewChild.required(AdminFormDialog);

  readonly vendorId = input.required<string>();
  readonly idPrefix = input('detail');
  readonly announce = output<string>();

  protected readonly t = CONSOLE_TABLE;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly choiceClass = CHOICE_INPUT_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly neutralClass = CONSOLE_NEUTRAL_BOX_CLASS;
  protected readonly formClass = VENDOR_FORM_CLASS;
  protected readonly fieldClass = VENDOR_FIELD_CLASS;
  protected readonly actionsClass = VENDOR_ACTIONS_CLASS;
  protected readonly linkClass = VENDOR_INLINE_LINK_CLASS;
  protected readonly offerDays = CLAIM_OFFER_DAYS;
  protected readonly labelMax = LABEL_MAX;
  protected readonly modes: readonly ClaimOfferMode[] = ['approve', 'queue'];
  protected readonly bases: readonly ClaimOfferBasis[] = ['us', 'group_b', 'contacted'];

  private readonly failedAlert = viewChild<ElementRef<HTMLElement>>('failedAlert');
  private readonly cancelFailedAlert = viewChild<ElementRef<HTMLElement>>('cancelFailedAlert');
  private readonly linkBox = viewChild<ElementRef<HTMLInputElement>>('linkBox');

  // ── List ───────────────────────────────────────────────────────────────────
  protected readonly data = signal<AdminClaimOffersResponse | null>(null);
  protected readonly loadFailed = signal(false);

  // ── The dialog ─────────────────────────────────────────────────────────────
  /** What the dialog shows. Kept until `(closed)`, so the reload after a write cannot
   *  empty the dialog while it closes. */
  protected readonly dialogFor = signal<OfferDialog | null>(null);
  protected readonly dialogTestId = computed(
    () => DIALOG_TEST_IDS[this.dialogFor()?.kind ?? 'make'],
  );
  protected readonly dialogTitle = computed(() => {
    switch (this.dialogFor()?.kind) {
      case 'erase':
        return $localize`:@@admin.claimOffers.erase.open:Delete an address's invitation data`;
      case 'optout':
        return $localize`:@@admin.claimOffers.optOutConfirm:Record the opt-out`;
      default:
        return $localize`:@@admin.claimOffers.open:Make a claim offer`;
    }
  });
  protected readonly dialogBusy = computed(
    () => this.pending() || this.erasePending() || this.optOutPending(),
  );

  // ── Create ─────────────────────────────────────────────────────────────────
  protected readonly email = signal('');
  protected readonly mode = signal<ClaimOfferMode>('approve');
  protected readonly label = signal('');
  protected readonly parentAck = signal(false);
  /** Why we may email the address (outreach rule 1). Required: no basis, no link. */
  protected readonly basis = signal<ClaimOfferBasis | null>(null);
  /** Set when the API refused the address as opted out: where the opt-out is stored. */
  protected readonly optedOut = signal<readonly string[] | null>(null);
  protected readonly overrideNote = signal('');
  protected readonly optedOutText = computed(() =>
    (this.optedOut() ?? []).map((source) => this.optOutSourceLabel(source)).join('; '),
  );
  protected readonly showErrors = signal(false);
  protected readonly pending = signal(false);
  protected readonly failedMessage = signal('');
  /** The link of the offer just made. Shown once: the server keeps only its hash. */
  protected readonly newLink = signal<string | null>(null);
  protected readonly copied = signal(false);

  protected readonly emailValid = computed(() => EMAIL_SHAPE.test(this.email().trim()));
  protected readonly needsParentAck = computed(() => !!this.data()?.parent_company);
  protected readonly parentAckValid = computed(() => !this.needsParentAck() || this.parentAck());
  protected readonly basisValid = computed(
    () => this.basis() !== null && (this.optedOut() === null || this.basis() === 'contacted'),
  );
  protected readonly overrideValid = computed(
    () => this.optedOut() === null || this.overrideNote().trim().length > 0,
  );

  // ── Reply opt-out ("They replied no") ──────────────────────────────────────
  /** The offer the dialog's "They replied no" form is for. */
  protected readonly optingOut = computed(() => {
    const open = this.dialogFor();
    return open?.kind === 'optout' ? open.offer : null;
  });
  protected readonly optOutNote = signal('');
  protected readonly optOutPending = signal(false);
  protected readonly optOutFailedMessage = signal('');
  protected readonly optOutShowErrors = signal(false);

  // ── Erase an address ───────────────────────────────────────────────────────
  protected readonly eraseEmail = signal('');
  protected readonly erasePending = signal(false);
  protected readonly eraseFailedMessage = signal('');
  protected readonly eraseShowErrors = signal(false);
  protected readonly eraseEmailValid = computed(() => EMAIL_SHAPE.test(this.eraseEmail().trim()));

  // ── Cancel ─────────────────────────────────────────────────────────────────
  protected readonly cancellingId = signal<string | null>(null);
  protected readonly cancelPending = signal(false);
  protected readonly cancelFailedMessage = signal('');

  constructor() {
    afterNextRender(() => void this.load());
  }

  protected async load(): Promise<void> {
    this.loadFailed.set(false);
    try {
      this.data.set(await this.api.list(this.vendorId()));
    } catch {
      this.loadFailed.set(true);
    }
  }

  protected stateLabel(state: ClaimOfferState): string {
    switch (state) {
      case 'created':
        return $localize`:@@admin.claimOffers.state.created:Created`;
      case 'opened':
        return $localize`:@@admin.claimOffers.state.opened:Opened`;
      case 'started':
        return $localize`:@@admin.claimOffers.state.started:Button pressed`;
      case 'signed_in':
        return $localize`:@@admin.claimOffers.state.signedIn:Signed in`;
      case 'claimed':
        return $localize`:@@admin.claimOffers.state.claimed:Claimed`;
      case 'expired':
        return $localize`:@@admin.claimOffers.state.expired:Expired`;
      case 'cancelled':
        return $localize`:@@admin.claimOffers.state.cancelled:Cancelled`;
    }
  }

  protected modeLabel(mode: ClaimOfferMode): string {
    return mode === 'approve'
      ? $localize`:@@admin.claimOffers.mode.approve:Approve on submit`
      : $localize`:@@admin.claimOffers.mode.queue:Send to the queue`;
  }

  protected isLive(offer: AdminClaimOffer): boolean {
    return offer.state !== 'claimed' && offer.state !== 'expired' && offer.state !== 'cancelled';
  }

  /** "Make a claim offer". From the click, never an effect (NG0602). The dialog opens on
   *  its title (the Title-First Dialog Rule). */
  protected openForm(): void {
    this.email.set('');
    this.mode.set('approve');
    this.label.set('');
    this.parentAck.set(false);
    this.basis.set(null);
    this.optedOut.set(null);
    this.overrideNote.set('');
    this.showErrors.set(false);
    this.failedMessage.set('');
    this.newLink.set(null);
    this.dialogFor.set({ kind: 'make' });
    this.dlg().open();
  }

  protected onInput(
    field: 'email' | 'label' | 'overrideNote' | 'optOutNote' | 'eraseEmail',
    event: Event,
  ): void {
    this[field].set((event.target as HTMLInputElement).value);
  }

  protected onParentAck(event: Event): void {
    this.parentAck.set((event.target as HTMLInputElement).checked);
  }

  protected async submit(): Promise<void> {
    if (this.pending()) return;
    if (
      !this.emailValid() ||
      !this.parentAckValid() ||
      !this.basisValid() ||
      !this.overrideValid()
    ) {
      this.showErrors.set(true);
      // The dialog renders in the CDK overlay, outside this host.
      afterNextRender(
        () =>
          this.document
            .querySelector<HTMLElement>(
              `[data-testid="${DIALOG_TEST_IDS.make}"] [aria-invalid="true"]`,
            )
            ?.focus(),
        { injector: this.injector },
      );
      return;
    }
    this.pending.set(true);
    this.failedMessage.set('');
    try {
      const res = await this.api.create(this.vendorId(), {
        email: this.email().trim(),
        mode: this.mode(),
        label: this.label().trim(),
        ...(this.needsParentAck() ? { parent_ack: this.parentAck() } : {}),
        basis: this.basis()!,
        ...(this.optedOut() ? { opt_out_override_note: this.overrideNote().trim() } : {}),
      });
      this.copied.set(false);
      this.newLink.set(res.link);
      this.pending.set(false);
      this.dlg().finish(
        $localize`:@@admin.claimOffers.announce.created:Offer made. Copy its link now: it is shown once.`,
        { reload: true },
      );
    } catch (err) {
      this.pending.set(false);
      const sources = this.optedOutSources(err);
      if (sources) this.optedOut.set(sources);
      this.failedMessage.set(this.errorMessage(err));
      afterNextRender(() => this.failedAlert()?.nativeElement.focus(), { injector: this.injector });
    }
  }

  protected async copyLink(): Promise<void> {
    const link = this.newLink();
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      this.copied.set(true);
      this.announce.emit($localize`:@@admin.claimOffers.announce.copied:Link copied.`);
    } catch {
      // No clipboard permission: the box is selected, so Ctrl+C still works.
      this.linkBox()?.nativeElement.select();
    }
  }

  protected askCancel(offerId: string): void {
    this.cancelFailedMessage.set('');
    this.cancellingId.set(offerId);
    this.focusSelector(`[id="${this.idPrefix()}-offer-cancel-confirm-${offerId}"]`);
  }

  protected keepOffer(): void {
    const id = this.cancellingId();
    this.cancellingId.set(null);
    if (id) this.focusSelector(`[id="${this.idPrefix()}-offer-cancel-${id}"]`);
  }

  protected onCancelEscape(event: Event): void {
    event.stopPropagation();
    if (!this.cancelPending()) this.keepOffer();
  }

  protected async confirmCancel(offerId: string): Promise<void> {
    if (this.cancelPending()) return;
    this.cancelPending.set(true);
    this.cancelFailedMessage.set('');
    try {
      await this.api.cancel(offerId);
      this.cancellingId.set(null);
      this.announce.emit(
        $localize`:@@admin.claimOffers.announce.cancelled:Offer cancelled. Its link now shows the normal claim page.`,
      );
      await this.load();
    } catch (err) {
      this.cancelFailedMessage.set(this.errorMessage(err));
      afterNextRender(() => this.cancelFailedAlert()?.nativeElement.focus(), {
        injector: this.injector,
      });
    } finally {
      this.cancelPending.set(false);
    }
  }

  protected basisLabel(basis: ClaimOfferBasis): string {
    switch (basis) {
      case 'us':
        return $localize`:@@admin.claimOffers.basis.us:United States work address`;
      case 'group_b':
        return $localize`:@@admin.claimOffers.basis.groupB:Group B country, condition met`;
      case 'contacted':
        return $localize`:@@admin.claimOffers.basis.contacted:They contacted us first`;
    }
  }

  /** "They replied no". From the click, never an effect (NG0602). The dialog opens on
   *  its title (the Title-First Dialog Rule). */
  protected askOptOut(offer: AdminClaimOffer): void {
    this.optOutNote.set('');
    this.optOutShowErrors.set(false);
    this.optOutFailedMessage.set('');
    this.cancellingId.set(null);
    this.dialogFor.set({ kind: 'optout', offer });
    this.dlg().open();
  }

  /**
   * The dialog has closed and the page is visible again: announce, then reload after a
   * write. On a cancel the CDK returns focus to the opener. After a new offer, focus goes
   * to its link, which is selected so it can be copied. After the other writes a reload
   * can re-render the opener, so focus goes back to it by id.
   */
  protected async onDialogClosed(result: AdminFormDialogResult): Promise<void> {
    const open = this.dialogFor();
    this.dialogFor.set(null);
    this.failedMessage.set('');
    this.eraseFailedMessage.set('');
    this.optOutFailedMessage.set('');
    if (result.message) this.announce.emit(result.message);
    if (!result.reload || !open) return;
    await this.load();
    const prefix = this.idPrefix();
    switch (open.kind) {
      case 'make':
        // The CDK put focus back on the opener, but the link is the next step: it is
        // shown once. Focusing the box selects it.
        afterNextRender(() => this.linkBox()?.nativeElement.focus(), { injector: this.injector });
        break;
      case 'erase':
        this.refocus([`${prefix}-erase-open`]);
        break;
      case 'optout':
        this.refocus([`${prefix}-offer-optout-${open.offer.id}`, `${prefix}-offer-open`]);
        break;
    }
  }

  protected async confirmOptOut(offer: AdminClaimOffer): Promise<void> {
    if (this.optOutPending()) return;
    if (!this.optOutNote().trim()) {
      this.optOutShowErrors.set(true);
      this.focusDocumentId(`${this.idPrefix()}-offer-optout-note-${offer.id}`);
      return;
    }
    this.optOutPending.set(true);
    this.optOutFailedMessage.set('');
    try {
      await this.api.recordOptOut({
        email: offer.email,
        note: this.optOutNote().trim(),
        claim_offer_id: offer.id,
      });
      this.optOutPending.set(false);
      this.dlg().finish(
        $localize`:@@admin.claimOffers.announce.optedOut:Opt-out recorded. We will not make another offer to this address.`,
        { reload: true },
      );
    } catch (err) {
      this.optOutPending.set(false);
      this.optOutFailedMessage.set(this.errorMessage(err));
      // The dialog renders in the CDK overlay, outside this host: look the id up on the document.
      this.focusDocumentId(`${this.idPrefix()}-offer-optout-failed`);
    }
  }

  /** The erasure. From the click, never an effect (NG0602). */
  protected openErase(): void {
    this.eraseEmail.set('');
    this.eraseShowErrors.set(false);
    this.eraseFailedMessage.set('');
    this.dialogFor.set({ kind: 'erase' });
    this.dlg().open();
  }

  protected async confirmErase(): Promise<void> {
    if (this.erasePending()) return;
    if (!this.eraseEmailValid()) {
      this.eraseShowErrors.set(true);
      this.focusDocumentId(`${this.idPrefix()}-erase-email`);
      return;
    }
    this.erasePending.set(true);
    this.eraseFailedMessage.set('');
    try {
      const res = await this.api.erase(this.eraseEmail().trim());
      this.erasePending.set(false);
      this.dlg().finish(
        res.offers_deleted === 0 && !res.opt_out_deleted
          ? $localize`:@@admin.claimOffers.announce.eraseNothing:We hold no claim offer or opt-out for that address.`
          : res.opt_out_deleted
            ? $localize`:@@admin.claimOffers.announce.erasedWithOptOut:Deleted ${res.offers_deleted}:count: claim offers and the opt-out.`
            : $localize`:@@admin.claimOffers.announce.erased:Deleted ${res.offers_deleted}:count: claim offers.`,
        { reload: true },
      );
    } catch (err) {
      this.erasePending.set(false);
      this.eraseFailedMessage.set(this.errorMessage(err));
      this.focusDocumentId(`${this.idPrefix()}-erase-failed`);
    }
  }

  private optedOutSources(err: unknown): readonly string[] | null {
    if (!(err instanceof HttpErrorResponse)) return null;
    const body = err.error as {
      error?: { code?: unknown; details?: { sources?: unknown } };
    };
    if (body?.error?.code !== 'CLAIM_OFFER_OPTED_OUT') return null;
    const sources = body.error.details?.sources;
    return Array.isArray(sources) ? sources.map(String) : [];
  }

  protected optOutSourceLabel(source: string): string {
    switch (source) {
      case 'opt_out_list':
        return $localize`:@@admin.claimOffers.optOutSource.list:they asked us not to email them`;
      case 'mailing_list':
        return $localize`:@@admin.claimOffers.optOutSource.mailingList:they unsubscribed from the mailing list`;
      case 'marketing_muted':
        return $localize`:@@admin.claimOffers.optOutSource.marketing:their account opted out of marketing email`;
      case 'complaint':
        return $localize`:@@admin.claimOffers.optOutSource.complaint:they marked one of our emails as spam`;
      default:
        return source;
    }
  }

  private focusDocumentId(id: string): void {
    afterNextRender(() => this.document.getElementById(id)?.focus(), { injector: this.injector });
  }

  private focusSelector(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }

  private errorMessage(err: unknown): string {
    if (err instanceof HttpErrorResponse) {
      const body = err.error as { error?: { code?: unknown; details?: { reason?: unknown } } };
      const code = body?.error?.code;
      if (code === 'CLAIM_OFFER_EXISTS') {
        return $localize`:@@admin.claimOffers.error.exists:This address already has a live offer for this company. Cancel it first.`;
      }
      if (code === 'CLAIM_OFFER_OPTED_OUT') {
        return $localize`:@@admin.claimOffers.error.optedOut:This address opted out of our email. Make an offer only if they wrote to us asking to claim: choose "They contacted us first" and say what they wrote.`;
      }
      if (code === 'CLAIM_OFFER_PARENT_UNACKNOWLEDGED') {
        return $localize`:@@admin.claimOffers.error.parent:Tick the box to confirm you checked who should claim this company.`;
      }
      if (code === 'GRANT_CONFLICT') {
        return body.error?.details?.reason === 'already_admin'
          ? $localize`:@@admin.claimOffers.error.staff:This address is a staff account. It cannot claim a company.`
          : $localize`:@@admin.claimOffers.error.otherVendor:This address already holds a seat on another company.`;
      }
      if (code === 'INVALID_STATE_TRANSITION') {
        return $localize`:@@admin.claimOffers.error.notLive:This offer is no longer live. Reload to see its state.`;
      }
    }
    return $localize`:@@admin.claimOffers.error.generic:Something went wrong. Nothing was changed. Try again.`;
  }
}
