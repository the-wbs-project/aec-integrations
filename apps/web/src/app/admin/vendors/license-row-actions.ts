import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  LOCALE_ID,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import {
  ADMIN_REASON_MAX,
  type AdminBillingLicense,
  type UpdateLicenseBody,
  type UpdateLicenseResponse,
} from '@aeci/shared';
import { LICENSE_GRANT_REFERENCE_MAX } from '@aeci/shared/entitlements';

import { formatTermDate } from '../../shared/term-date/format-term-date';
import { AdminLicensesApi } from './admin-licenses-api';
import type { BillingLicenseRow } from './billing-licenses-table';
import { AecButton } from '../../shared/button/button';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import { VENDOR_ACTIONS_CLASS, VENDOR_FIELD_CLASS } from './vendor-console-classes';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';

/** Which edits a license offers. Mirrors the API's refusals, so no button leads to one. */
export interface LicenseRowActionSet {
  /** Live and not Stripe. An open-ended license reads "Set end date". */
  readonly extend: boolean;
  /** Live invoice licenses only. */
  readonly reference: boolean;
  /** Any live license, Stripe included. */
  readonly revoke: boolean;
}

export function licenseRowActions(license: AdminBillingLicense): LicenseRowActionSet {
  const live = license.live;
  return {
    extend: live && license.source !== 'stripe',
    reference: live && license.source === 'invoice',
    revoke: live,
  };
}

/** The UTC calendar day of a stored ISO end, the form a date input holds. */
function utcDay(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * The earliest `YYYY-MM-DD` a new end date may take: the day after the current end,
 * or the day after today on an open-ended license. Shared with the bulk actions.
 */
export function licenseMinEndDay(license: AdminBillingLicense, now: Date = new Date()): string {
  const end = license.ends_at;
  const from = end ? new Date(`${utcDay(end)}T00:00:00Z`) : new Date(now.getTime());
  from.setUTCDate(from.getUTCDate() + 1);
  return from.toISOString().slice(0, 10);
}

type Mode = 'extend' | 'reference' | 'revoke';

/**
 * The per-license actions on the admin Billing tab (AECI-1371, E4.2): Extend (or Set
 * end date), Change reference, Revoke. Rendered in `BillingLicensesTable`'s Actions
 * column through its `rowActions` seam.
 *
 * ── WHAT EACH ACTION DOES ───────────────────────────────────────────────────
 *  - Extend moves the end date later. Nothing else changes, so no page purges.
 *  - Change reference rewrites an invoice license's reference.
 *  - Revoke ends the license now. On a product, the product drops to Free, its
 *    vendor loses the edit right on its Managed fields (decision 14), and the vendor is emailed.
 *    The vendor reads the reason in its portal messages. The internal note stays in
 *    the audit trail. The confirm copy says all of this before the operator presses.
 *
 * Ended licenses offer nothing (no un-end). Stripe licenses offer only Revoke: Stripe
 * owns their term and invoice.
 *
 * ── THE DIALOG (AECI-2549) ──────────────────────────────────────────────────
 * The row keeps only its openers. Each opens the shared `AdminFormDialog`
 * (`DESIGN.md` "The Detached-Form Rule"), which opens on its title and names the
 * product. The dialog sits at this component's root, outside the openers' `@if`, so a
 * revoke that leaves the row no action cannot destroy it. The row template is the vendor
 * page's, and the table tracks rows by license id, so this component, and its dialog,
 * outlive the billing refetch a write starts. Escape and Close do nothing while the
 * request runs. A refusal keeps the dialog open and focuses its message, because the
 * confirm button was disabled while the request ran. A success closes the dialog, then
 * emits {@link changed} and {@link announce} once the page is visible again (AECI-2126).
 * The CDK returns focus to the opener. A revoke's refetch removes it, so the host moves
 * focus to the Subscriptions heading, if it was lost (AECI-2001).
 *
 * ── HOST-OWNED CHROME ───────────────────────────────────────────────────────
 * No heading and no live region on the page, like `GrantLicensesControl`: `VendorDetail`
 * owns the page's `role="status"` region. Announcements leave through {@link announce};
 * the host refetches the billing and the audit trail on {@link changed}.
 */
@Component({
  selector: 'aec-license-row-actions',
  imports: [AecButton, AecFormSubmit, AdminDialogBody, AdminFormDialog],
  templateUrl: './license-row-actions.html',
})
export class LicenseRowActions {
  private readonly api = inject(AdminLicensesApi);
  private readonly locale = inject(LOCALE_ID);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();

  readonly row = input.required<BillingLicenseRow>();
  /** Prefix for the form controls' `id`/`for` pairs. Unique per row. */
  readonly idPrefix = input.required<string>();

  /** A committed edit. The host refetches the billing and the audit trail. */
  readonly changed = output<UpdateLicenseResponse>();
  /** Text for the host's polite live region. */
  readonly announce = output<string>();

  protected readonly reasonMax = ADMIN_REASON_MAX;
  protected readonly referenceMax = LICENSE_GRANT_REFERENCE_MAX;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  protected readonly fieldClass = VENDOR_FIELD_CLASS;
  protected readonly actionsClass = VENDOR_ACTIONS_CLASS;

  protected readonly license = computed(() => this.row().license);
  protected readonly actions = computed(() => licenseRowActions(this.license()));
  protected readonly anyAction = computed(() => {
    const a = this.actions();
    return a.extend || a.reference || a.revoke;
  });
  /** No end date yet: the extend reads "Set end date". */
  protected readonly openEnded = computed(() => this.license().ends_at === null);
  protected readonly productName = computed(() => this.license().assigned_product?.name ?? null);

  /** The action the dialog shows. Kept until the dialog has closed. */
  protected readonly mode = signal<Mode | null>(null);
  protected readonly endsAt = signal('');
  protected readonly reference = signal('');
  protected readonly reason = signal('');
  protected readonly internalNote = signal('');
  protected readonly reasonError = signal(false);
  protected readonly pending = signal(false);
  protected readonly failedMessage = signal('');

  private readonly dialog = viewChild.required(AdminFormDialog);
  private readonly reasonInput = viewChild<ElementRef<HTMLTextAreaElement>>('reasonInput');
  private readonly failedAlert = viewChild<ElementRef<HTMLElement>>('failedAlert');
  /** The committed write, handed to the host once the dialog has closed. */
  private committed: UpdateLicenseResponse | null = null;

  /** The dialog's title says what the action does. */
  protected readonly dialogTitle = computed(() => {
    switch (this.mode()) {
      case 'extend':
        return this.openEnded()
          ? $localize`:@@admin.vendors.licenseActions.dialog.setEnd:Set an end date on this subscription`
          : $localize`:@@admin.vendors.licenseActions.dialog.extend:Extend this subscription`;
      case 'reference':
        return $localize`:@@admin.vendors.licenseActions.dialog.reference:Change this subscription's reference`;
      case 'revoke':
        return $localize`:@@admin.vendors.licenseActions.dialog.revoke:Revoke this subscription`;
      default:
        return '';
    }
  });
  /** The subscription's product, as its row heading reads. */
  protected readonly dialogSubtitle = computed(
    () => this.productName() ?? $localize`:@@admin.vendors.billing.licenses.unassigned:Unassigned`,
  );
  /** The row's source and reference, as its Source cell reads. */
  protected readonly dialogDetail = computed(() =>
    [this.row().sourceLabel, this.license().reference].filter(Boolean).join(' · '),
  );

  /** The earliest day the date input should offer: the day after the current end. */
  protected readonly minEnd = computed(() => licenseMinEndDay(this.license()));

  /** `YYYY-MM-DD` strings compare correctly as text. */
  protected readonly endTooEarly = computed(
    () => this.endsAt() !== '' && this.endsAt() < this.minEnd(),
  );
  protected readonly canExtend = computed(() => this.endsAt() !== '' && !this.endTooEarly());
  protected readonly canReference = computed(() => {
    const value = this.reference().trim();
    return (
      value !== '' &&
      value.length <= LICENSE_GRANT_REFERENCE_MAX &&
      value !== (this.license().reference ?? '')
    );
  });

  /** The opener's `id`, for the focus fallback once the dialog has closed. */
  protected openerId(mode: Mode): string {
    return `${this.idPrefix()}-license-open-${mode}`;
  }

  /** Runs in the opener's click, never an effect (NG0602). The dialog opens on its title. */
  protected open(mode: Mode): void {
    this.failedMessage.set('');
    this.reasonError.set(false);
    this.endsAt.set('');
    this.reference.set(this.license().reference ?? '');
    this.reason.set('');
    this.internalNote.set('');
    this.committed = null;
    this.mode.set(mode);
    this.dialog().open();
  }

  /** Cancel. The dialog ignores it while the request runs. */
  protected close(): void {
    this.dialog().close();
  }

  /**
   * The dialog has closed, so the page is visible again. A committed write reaches the
   * host now: it refetches, and its region announces. The CDK has returned focus to the
   * opener. When a refetch removes it, another opener on the row takes focus, else the
   * host's heading does.
   */
  protected onDialogClosed(result: AdminFormDialogResult): void {
    const mode = this.mode();
    const committed = this.committed;
    this.committed = null;
    this.mode.set(null);
    this.failedMessage.set('');
    this.reasonError.set(false);
    if (committed) this.changed.emit(committed);
    if (result.message) this.announce.emit(result.message);
    if (mode) {
      const order: Mode[] = [mode, 'extend', 'reference', 'revoke'];
      this.refocus(order.map((m) => this.openerId(m)));
    }
  }

  protected onEndInput(event: Event): void {
    this.endsAt.set((event.target as HTMLInputElement).value);
  }

  protected onReferenceInput(event: Event): void {
    this.reference.set((event.target as HTMLInputElement).value);
  }

  protected onReasonInput(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
    if (this.reasonError() && this.reason().trim()) this.reasonError.set(false);
  }

  protected onNoteInput(event: Event): void {
    this.internalNote.set((event.target as HTMLTextAreaElement).value);
  }

  protected submitExtend(): Promise<void> {
    if (!this.canExtend()) return Promise.resolve();
    return this.send({ action: 'extend', ends_at: this.endsAt() });
  }

  protected submitReference(): Promise<void> {
    if (!this.canReference()) return Promise.resolve();
    return this.send({ action: 'reference', reference: this.reference().trim() });
  }

  protected submitRevoke(): Promise<void> {
    const reason = this.reason().trim();
    if (!reason) {
      this.reasonError.set(true);
      this.reasonInput()?.nativeElement.focus();
      return Promise.resolve();
    }
    const note = this.internalNote().trim();
    return this.send({ action: 'revoke', reason, ...(note ? { internalNote: note } : {}) });
  }

  private async send(input: UpdateLicenseBody): Promise<void> {
    if (this.pending()) return;
    this.failedMessage.set('');
    this.pending.set(true);
    try {
      const result = await this.api.updateLicense(this.license().id, input);
      this.committed = result;
      this.pending.set(false);
      this.dialog().finish(this.announcementFor(result));
    } catch (err) {
      this.pending.set(false);
      this.failedMessage.set(licenseErrorMessage(err));
      // The confirm button was disabled while the request ran, which drops focus.
      afterNextRender(() => this.failedAlert()?.nativeElement.focus(), {
        injector: this.injector,
      });
    }
  }

  /** Names the product and what happened to its plan, or that nothing changed. */
  private announcementFor(result: UpdateLicenseResponse): string {
    const product = this.productName();
    if (!result.changed) {
      return $localize`:@@admin.vendors.licenseActions.announce.unchanged:The subscription already had that reference. Nothing changed.`;
    }
    switch (result.action) {
      case 'extend': {
        const date = result.license.ends_at
          ? formatTermDate(result.license.ends_at, this.locale)
          : '';
        return $localize`:@@admin.vendors.licenseActions.announce.extended:Subscription now ends on ${date}:DATE:.`;
      }
      case 'reference': {
        const reference = result.license.reference ?? '';
        return $localize`:@@admin.vendors.licenseActions.announce.referenced:Subscription reference changed to ${reference}:REFERENCE:.`;
      }
      case 'revoke':
        return product
          ? $localize`:@@admin.vendors.licenseActions.announce.revokedProduct:Subscription ended by AECi. ${product}:PRODUCT: is on the Free plan now, and the vendor was told why.`
          : $localize`:@@admin.vendors.licenseActions.announce.revoked:Subscription ended by AECi. It was not on a product, so no plan changed. The vendor was told why.`;
    }
  }
}

/** Each status the endpoint returns gets a sentence the operator can act on.
 *  Shared with the bulk actions. */
export function licenseErrorMessage(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    if (err.status === 400) {
      return $localize`:@@admin.vendors.licenseActions.error.invalid:Check the form: a new end date must be after the current one, and a reference or reason cannot be blank.`;
    }
    if (err.status === 404) {
      return $localize`:@@admin.vendors.licenseActions.error.gone:We could not find this subscription. Reload the page.`;
    }
    if (err.status === 409) {
      return $localize`:@@admin.vendors.licenseActions.error.stripe:Stripe manages this subscription. Change its term or invoice in Stripe. Nothing was changed.`;
    }
    if (err.status === 422) {
      return $localize`:@@admin.vendors.licenseActions.error.state:This subscription changed or ended since you opened it, or this change does not apply to it. Reload the page and try again. Nothing was changed.`;
    }
    if (err.status === 403) {
      return $localize`:@@admin.vendors.licenseActions.error.forbidden:You do not have permission to change subscriptions.`;
    }
    if (err.status === 429) {
      return $localize`:@@admin.vendors.licenseActions.error.rateLimited:Too many changes at once. Wait a minute, then try again.`;
    }
  }
  return $localize`:@@admin.vendors.licenseActions.error.failed:Something went wrong. Please try again.`;
}
