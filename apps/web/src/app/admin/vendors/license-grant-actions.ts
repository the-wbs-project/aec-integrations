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
  LICENSE_GRANT_WITHDRAW_REASON_MAX,
  type AdminLicenseGrant,
  type WithdrawLicenseGrantResponse,
} from '@aeci/shared';

import { formatTermDate } from '../../shared/term-date/format-term-date';
import { AdminLicensesApi } from './admin-licenses-api';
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

/**
 * The Withdraw action on a pending grant row of the admin Billing tab (AECI-1615;
 * `PATCH /api/admin/license-grants/:id`). Rendered in `BillingLicensesTable`'s Grants
 * section through its `grantActions` seam, as `LicenseRowActions` is for licenses.
 *
 * Only a `pending_acceptance` grant offers it. The confirm is never a browser
 * `confirm()`, and it needs a reason, which stays in AECi's records. A withdrawn grant
 * writes no licenses, sends no email and changes no page.
 *
 * The confirm is danger (AECI-2124): nothing restores a withdrawn grant. Granting again
 * makes a new grant and emails the owner seats a second time.
 *
 * ── THE DIALOG (AECI-2549) ──────────────────────────────────────────────────
 * The row keeps only Withdraw. It opens the shared `AdminFormDialog` (`DESIGN.md` "The
 * Detached-Form Rule"), which opens on its title and names the grant. The dialog sits at
 * this component's root, outside the opener's `@if`, so the refetch that removes Withdraw
 * cannot destroy it. The table tracks grant rows by id, so this component outlives that
 * refetch. Escape and Close do nothing while the request runs. A refusal keeps the dialog
 * open and focuses its message, because the confirm button was disabled while the
 * request ran. A withdraw closes the dialog, then emits {@link changed} and
 * {@link announce} once the page is visible again (AECI-2126). The refetch removes
 * Withdraw, so the host moves focus to the Grants heading, if it was lost (AECI-2001).
 *
 * ── HOST-OWNED CHROME ───────────────────────────────────────────────────────
 * No heading and no live region on the page: `VendorDetail` owns the page's
 * `role="status"` region. Announcements leave through {@link announce}; the host
 * refetches the billing and the audit trail on {@link changed}.
 */
@Component({
  selector: 'aec-license-grant-actions',
  imports: [AecButton, AecFormSubmit, AdminDialogBody, AdminFormDialog],
  template: `
    @if (grant().status !== 'pending_acceptance') {
      <span class="text-(--text-tertiary)" aria-hidden="true">&ndash;</span>
      <span class="sr-only" i18n="@@admin.vendors.billing.grants.noAction"
        >No action on a grant that is not waiting</span
      >
    } @else {
      <button
        aecButton
        variant="secondary"
        compact
        type="button"
        aria-haspopup="dialog"
        [id]="idPrefix() + '-grant-withdraw-open'"
        (click)="openForm()"
        data-testid="grant-withdraw-open"
        i18n="@@admin.vendors.billing.grants.withdraw"
      >
        Withdraw
      </button>
    }
    <aec-admin-form-dialog
      #dlg
      dialogTitle="Withdraw this grant"
      i18n-dialogTitle="@@admin.vendors.billing.grants.dialogTitle"
      [subtitle]="subtitle()"
      [subtitleDetail]="subtitleDetail()"
      [busy]="pending()"
      testId="grant-withdraw-dialog"
      (closed)="onDialogClosed($event)"
    >
      <ng-template aecAdminDialogBody>
        <form
          method="dialog"
          novalidate
          class="grid gap-4"
          (aecSubmit)="submit()"
          data-testid="grant-withdraw-form"
        >
          <p [class]="noticeClass" i18n="@@admin.vendors.billing.grants.confirm">
            Withdraw this grant? The owner can no longer accept it. No subscription is written and
            no email is sent. There is no undo on this screen.
          </p>
          <div [class]="fieldClass">
            <label
              [attr.for]="idPrefix() + '-grant-reason'"
              [class]="labelClass"
              i18n="@@admin.vendors.billing.grants.reasonLabel"
            >
              Reason (required)
            </label>
            <p
              [id]="idPrefix() + '-grant-reason-help'"
              [class]="hintClass"
              i18n="@@admin.vendors.billing.grants.reasonHelp"
            >
              Kept in AECi's records with your name. Up to {{ reasonMax }} characters.
            </p>
            <textarea
              #reasonInput
              [id]="idPrefix() + '-grant-reason'"
              rows="2"
              [attr.maxlength]="reasonMax"
              required
              [disabled]="pending()"
              [attr.aria-describedby]="
                reasonError()
                  ? idPrefix() + '-grant-reason-help ' + idPrefix() + '-grant-reason-error'
                  : idPrefix() + '-grant-reason-help'
              "
              [attr.aria-invalid]="reasonError() ? 'true' : null"
              [value]="reason()"
              (input)="onReasonInput($event)"
              data-testid="grant-withdraw-reason"
              [class]="inputClass"
              class="min-h-20 resize-y"
            ></textarea>
            @if (reasonError()) {
              <p
                [id]="idPrefix() + '-grant-reason-error'"
                role="alert"
                [class]="errorClass"
                data-testid="grant-withdraw-reason-error"
                i18n="@@admin.vendors.billing.grants.reasonRequired"
              >
                Enter a reason for withdrawing this grant.
              </p>
            }
          </div>
          @if (failedMessage()) {
            <p #failedAlert tabindex="-1" role="alert" [class]="failedClass">
              {{ failedMessage() }}
            </p>
          }
          <div [class]="actionsClass">
            <button
              aecButton
              variant="danger"
              compact
              type="submit"
              [disabled]="pending()"
              data-testid="grant-withdraw-confirm"
            >
              @if (pending()) {
                <span i18n="@@admin.vendors.licenseActions.working">Working…</span>
              } @else {
                <span i18n="@@admin.vendors.billing.grants.confirmButton">Confirm withdraw</span>
              }
            </button>
            <button
              aecButton
              variant="ghost"
              type="button"
              (click)="dlg.close()"
              [disabled]="pending()"
              i18n="@@admin.vendors.licenseActions.cancel"
            >
              Cancel
            </button>
          </div>
        </form>
      </ng-template>
    </aec-admin-form-dialog>
  `,
})
export class LicenseGrantActions {
  private readonly api = inject(AdminLicensesApi);
  private readonly injector = inject(Injector);
  private readonly locale = inject(LOCALE_ID);
  private readonly refocus = injectRefocus();

  readonly grant = input.required<AdminLicenseGrant>();
  /** Prefix for the form controls' `id`/`for` pairs. Unique per row. */
  readonly idPrefix = input.required<string>();

  /** A committed withdraw. The host refetches the billing and the audit trail. */
  readonly changed = output<WithdrawLicenseGrantResponse>();
  /** Text for the host's polite live region. */
  readonly announce = output<string>();

  protected readonly reasonMax = LICENSE_GRANT_WITHDRAW_REASON_MAX;
  protected readonly reason = signal('');
  protected readonly reasonError = signal(false);
  protected readonly pending = signal(false);
  protected readonly failedMessage = signal('');

  /** How many subscriptions the grant would write, and when they end. */
  protected readonly subtitle = computed(() => {
    const grant = this.grant();
    const date = formatTermDate(grant.ends_at, this.locale);
    const count = grant.quantity;
    return count === 1
      ? $localize`:@@admin.vendors.billing.grants.dialogSubtitleOne:1 subscription, ending ${date}:DATE:`
      : $localize`:@@admin.vendors.billing.grants.dialogSubtitle:${count}:COUNT: subscriptions, ending ${date}:DATE:`;
  });
  /** The grant's reference, when it has one. */
  protected readonly subtitleDetail = computed(() => this.grant().reference ?? null);

  private readonly dialog = viewChild.required(AdminFormDialog);
  private readonly reasonInput = viewChild<ElementRef<HTMLTextAreaElement>>('reasonInput');
  private readonly failedAlert = viewChild<ElementRef<HTMLElement>>('failedAlert');
  /** The committed withdraw, handed to the host once the dialog has closed. */
  private committed: WithdrawLicenseGrantResponse | null = null;

  /** Runs in the opener's click, never an effect (NG0602). The dialog opens on its title. */
  protected openForm(): void {
    this.reason.set('');
    this.reasonError.set(false);
    this.failedMessage.set('');
    this.committed = null;
    this.dialog().open();
  }

  /**
   * The dialog has closed, so the page is visible again. A committed withdraw reaches
   * the host now: it refetches, and its region announces. The refetch removes Withdraw,
   * so the host's Grants heading takes focus if it was lost.
   */
  protected onDialogClosed(result: AdminFormDialogResult): void {
    const committed = this.committed;
    this.committed = null;
    this.failedMessage.set('');
    this.reasonError.set(false);
    if (committed) this.changed.emit(committed);
    if (result.message) this.announce.emit(result.message);
    this.refocus([this.idPrefix() + '-grant-withdraw-open']);
  }

  protected onReasonInput(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
    if (this.reasonError() && this.reason().trim()) this.reasonError.set(false);
  }

  protected async submit(): Promise<void> {
    if (this.pending()) return;
    const reason = this.reason().trim();
    if (!reason || reason.length > LICENSE_GRANT_WITHDRAW_REASON_MAX) {
      this.reasonError.set(true);
      this.reasonInput()?.nativeElement.focus();
      return;
    }
    this.failedMessage.set('');
    this.pending.set(true);
    try {
      const result = await this.api.withdrawLicenseGrant(this.grant().id, reason);
      this.committed = result;
      this.pending.set(false);
      this.dialog().finish(
        $localize`:@@admin.vendors.billing.grants.announce.withdrawn:Grant withdrawn. The owner can no longer accept it.`,
      );
    } catch (err) {
      this.pending.set(false);
      this.failedMessage.set(withdrawErrorMessage(err));
      // AECI-1994: the confirm button was disabled while the request ran, which drops focus.
      afterNextRender(() => this.failedAlert()?.nativeElement.focus(), {
        injector: this.injector,
      });
    }
  }

  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  protected readonly fieldClass = VENDOR_FIELD_CLASS;
  protected readonly actionsClass = VENDOR_ACTIONS_CLASS;
}

/** Each status the withdraw endpoint returns gets a sentence the operator can act on. */
function withdrawErrorMessage(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    switch (err.status) {
      case 400:
        return $localize`:@@admin.vendors.billing.grants.error.invalid:Enter a reason of up to ${LICENSE_GRANT_WITHDRAW_REASON_MAX}:MAX: characters.`;
      case 404:
        return $localize`:@@admin.vendors.billing.grants.error.gone:We could not find this grant. Reload the page.`;
      case 422:
        return $localize`:@@admin.vendors.billing.grants.error.notPending:This grant is no longer waiting. An owner may have accepted it, or it expired. Reload the page. Nothing was changed.`;
      case 403:
        return $localize`:@@admin.vendors.billing.grants.error.forbidden:You do not have permission to withdraw grants.`;
      case 429:
        return $localize`:@@admin.vendors.licenseActions.error.rateLimited:Too many changes at once. Wait a minute, then try again.`;
    }
  }
  return $localize`:@@admin.vendors.licenseActions.error.failed:Something went wrong. Please try again.`;
}
