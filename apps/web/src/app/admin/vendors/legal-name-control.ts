import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { AdminUpdateVendorLegalNameRequestSchema, VENDOR_LEGAL_NAME_MAX } from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AdminDialogBody, AdminFormDialog, injectRefocus } from '../console/admin-form-dialog';
import { AdminLicensesApi } from './admin-licenses-api';
import { isReplayedEvent } from '../../core/event-replay';

/**
 * The company legal name on the admin Billing tab (AECI-1625). Projected into the "Legal
 * name" row of `BillingLicensesTable` through its `[legalName]` slot. Shows
 * `vendors.legal_name`, and on "Change" a dialog with the form over
 * `PUT /api/admin/vendors/:id/billing/legal-name`. A checkout acceptance records the name.
 *
 * `BillingEmailControl` is the model, for the Same-Behavior Rule: same idiom, same field
 * classes, same pessimistic save. Await the write, then hand the stored name to the host
 * through {@link changed}. A failure stays here, in the form's own alert. An empty field
 * clears the name (`null`).
 *
 * ── LOOK AND FOCUS (AECI-2124, AECI-2549) ───────────────────────────────────
 * The value and a compact secondary Change fill the table's account row, as the
 * console's inline control draws it. Change opens the shared `AdminFormDialog`
 * (`DESIGN.md` "The Detached-Form Rule"): the field, its help, its error, a compact
 * primary Save and a ghost Cancel. `AdminInlineControl` itself is not used, because this
 * form keeps its own words ("Saving…", the field's own label and the Change button's
 * name) and its native length cap. The dialog opens on its title. Escape and Close do
 * nothing while the save runs. A refused save keeps the dialog open and focuses its
 * message, because Save was disabled while it ran. A save closes the dialog, and the
 * CDK returns focus to Change.
 *
 * ── HOST-OWNED CHROME ───────────────────────────────────────────────────────
 * No heading and no live region on the page: `VendorDetail` owns the page's
 * `role="status"` region and announces on {@link changed}, which fires once the dialog
 * has closed (AECI-2126).
 */
@Component({
  selector: 'aec-legal-name-control',
  template: `
    <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
      @if (current(); as name) {
        <span
          class="min-w-0 font-semibold text-(--text-primary) wrap-anywhere"
          data-testid="legal-name-value"
          >{{ name }}</span
        >
      } @else {
        <span
          class="text-(--text-secondary)"
          data-testid="legal-name-value"
          i18n="@@admin.vendors.billing.legalName.notSet"
          >Not set</span
        >
      }
      <button
        aecButton
        variant="secondary"
        compact
        type="button"
        aria-haspopup="dialog"
        [id]="openerId"
        aria-label="Change company legal name"
        i18n-aria-label="@@admin.vendors.billing.legalName.changeLabel"
        (click)="open()"
      >
        <span i18n="@@admin.vendors.billing.legalName.change">Change</span>
      </button>
    </div>
    <aec-admin-form-dialog
      #dlg
      dialogTitle="Change company legal name"
      i18n-dialogTitle="@@admin.vendors.billing.legalName.changeLabel"
      [busy]="busy()"
      testId="legal-name-dialog"
      (closed)="onDialogClosed()"
    >
      <ng-template aecAdminDialogBody>
        <form
          method="dialog"
          class="grid gap-2"
          [attr.aria-busy]="busy() ? 'true' : null"
          (submit)="submit($event)"
          novalidate
        >
          <div class="grid gap-2">
            <label
              [class]="labelClass"
              for="admin-legal-name-input"
              i18n="@@admin.vendors.billing.legalName.inputLabel"
              >Company legal name</label
            >
            <input
              #nameInput
              id="admin-legal-name-input"
              type="text"
              name="legal_name"
              autocomplete="off"
              [attr.maxlength]="maxLength"
              [value]="draft()"
              (input)="onInput($event)"
              [attr.aria-invalid]="error() ? 'true' : null"
              [attr.aria-describedby]="
                error() ? 'admin-legal-name-hint admin-legal-name-error' : 'admin-legal-name-hint'
              "
              [class]="inputClass"
            />
            <p
              [class]="hintClass"
              id="admin-legal-name-hint"
              i18n="@@admin.vendors.billing.legalName.hint"
            >
              The name a checkout acceptance records. Leave it empty to remove the name.
            </p>
            @if (error(); as message) {
              <p
                #errorEl
                id="admin-legal-name-error"
                tabindex="-1"
                [class]="errorClass"
                role="alert"
              >
                {{ message }}
              </p>
            }
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-3">
            <button aecButton compact type="submit" [disabled]="busy()">
              @if (busy()) {
                <span i18n="@@admin.vendors.billing.legalName.saving">Saving…</span>
              } @else {
                <span i18n="@@admin.vendors.billing.legalName.save">Save</span>
              }
            </button>
            <button
              aecButton
              variant="ghost"
              type="button"
              [disabled]="busy()"
              (click)="dlg.close()"
            >
              <span i18n="@@admin.vendors.billing.legalName.cancel">Cancel</span>
            </button>
          </div>
        </form>
      </ng-template>
    </aec-admin-form-dialog>
  `,
  imports: [AecButton, AdminDialogBody, AdminFormDialog],
  styles: [':host { display: block; }'],
})
export class LegalNameControl {
  private readonly api = inject(AdminLicensesApi);
  private readonly injector = inject(Injector);

  readonly vendorId = input.required<string>();
  /** The stored legal name, `null` when none is set. */
  readonly current = input.required<string | null>();

  /** The name as stored after a committed write. `null` = cleared. */
  readonly changed = output<string | null>();

  protected readonly draft = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  private readonly dialog = viewChild.required(AdminFormDialog);
  private readonly refocus = injectRefocus();
  /** The stored value after a committed write, handed to the host once the dialog has closed. */
  private committed: { readonly value: string | null } | null = null;
  private readonly errorEl = viewChild<ElementRef<HTMLElement>>('errorEl');
  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');

  protected readonly openerId = 'admin-legal-name-change';
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly maxLength = VENDOR_LEGAL_NAME_MAX;

  /** Runs in Change's click, never an effect (NG0602). The dialog opens on its title. */
  protected open(): void {
    this.draft.set(this.current() ?? '');
    this.error.set(null);
    this.committed = null;
    this.dialog().open();
  }

  /**
   * The dialog has closed, so the page is visible again. A committed save reaches the
   * host now, which patches the shown value and announces. The CDK has returned focus
   * to Change.
   */
  protected onDialogClosed(): void {
    const committed = this.committed;
    this.committed = null;
    this.error.set(null);
    if (committed) this.changed.emit(committed.value);
    this.refocus([this.openerId]);
  }

  protected onInput(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
    this.error.set(null);
  }

  protected async submit(event: Event): Promise<void> {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    if (this.busy()) return;
    const trimmed = this.draft().trim();
    const next = trimmed === '' ? null : trimmed;
    if (!AdminUpdateVendorLegalNameRequestSchema.safeParse({ legal_name: next }).success) {
      this.error.set(INVALID_NAME());
      afterNextRender(() => this.nameInput()?.nativeElement.focus(), { injector: this.injector });
      return;
    }

    this.busy.set(true);
    this.error.set(null);
    try {
      const response = await this.api.updateLegalName(this.vendorId(), next);
      this.committed = { value: response.legal_name };
      this.busy.set(false);
      this.dialog().finish(
        response.legal_name === null
          ? $localize`:@@admin.vendors.billing.legalName.cleared:Company legal name removed.`
          : $localize`:@@admin.vendors.billing.legalName.saved:Company legal name saved.`,
      );
    } catch (err) {
      this.busy.set(false);
      this.error.set(adminLegalNameErrorMessage(err));
      afterNextRender(() => this.errorEl()?.nativeElement.focus(), { injector: this.injector });
    }
  }
}

const INVALID_NAME = (): string =>
  $localize`:@@admin.vendors.billing.legalName.error.invalid:Enter a name of 200 characters or fewer.`;

/** Map the write's refusals onto copy that says what to do next. Structural on the
 *  status as well as `instanceof`, because the admin bundle is lazily split. */
export function adminLegalNameErrorMessage(err: unknown): string {
  const status =
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : null;
  const code =
    err instanceof HttpErrorResponse
      ? ((err.error as { error?: { code?: string } } | null)?.error?.code ?? null)
      : null;
  if (code === 'RATE_LIMITED' || status === 429) {
    return $localize`:@@admin.vendors.billing.legalName.error.rate:Too many changes in a short time. Try again in a minute.`;
  }
  switch (status) {
    case 400:
      return INVALID_NAME();
    case 404:
      return $localize`:@@admin.vendors.billing.legalName.error.notFound:This vendor no longer exists. Reload the page.`;
    default:
      return $localize`:@@admin.vendors.billing.legalName.error.generic:Could not save the company legal name. Try again.`;
  }
}
