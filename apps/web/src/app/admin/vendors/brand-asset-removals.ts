import { DOCUMENT, DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { ADMIN_REASON_MAX, type BrandAssetRemoval } from '@aeci/shared';

import { AdminVendorsApi } from './admin-vendors-api';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { AecButton } from '../../shared/button/button';
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { CONSOLE_CAPTION_CLASS, CONSOLE_TABLE } from '../console/console-table';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';
import {
  VENDOR_ACTIONS_CLASS,
  VENDOR_FIELD_CLASS,
  VENDOR_FORM_CLASS,
  VENDOR_PANEL_CLASS,
} from './vendor-console-classes';
import {
  CONSOLE_FAILED_TEXT_CLASS,
  CONSOLE_LOAD_FAILED_CLASS,
  CONSOLE_NOTICE_CLASS,
  CONSOLE_STATUS_LINE_CLASS,
} from '../console/console-detail';

type HoldAction = 'hold' | 'lift';

/**
 * "Pending brand-asset removals" on `/admin/vendors` (AECI-1618, `ADMIN_PANEL_SPEC.md`
 * §5.7, `STAGE_2_5_SPEC.md` §11). It lists each company whose claim ended and whose
 * vendor-set logos the daily job has not yet removed.
 *
 * A hold delays a removal, and never past `limit_at`. Both dates come from the API, so
 * this screen computes nothing. Hold and Lift hold open the console's form dialog
 * (AECI-2549, `DESIGN.md` "The Detached-Form Rule"): the reason field is the
 * confirmation. The dialog closes on success, then the section announces, reloads and
 * returns focus to the row's button, which keeps one id as it flips between the two.
 *
 * It sits above the vendor table because that table scroll-pages, so anything under it
 * is out of reach. The API returns the whole pending set, so the section has no paging.
 * The set empties at each daily run unless a hold keeps a company on it.
 */
@Component({
  selector: 'aec-brand-asset-removals',
  imports: [AecButton, AecFormSubmit, AdminDialogBody, AdminFormDialog, DatePipe, RouterLink],
  templateUrl: './brand-asset-removals.html',
})
export class BrandAssetRemovals {
  private readonly api = inject(AdminVendorsApi);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly refocus = injectRefocus();
  private readonly dlg = viewChild.required(AdminFormDialog);

  // AECI-2112: the console recipe (mock-up 14) and the queues' form pieces.
  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = VENDOR_PANEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly statusLineClass = CONSOLE_STATUS_LINE_CLASS;
  protected readonly loadFailedClass = CONSOLE_LOAD_FAILED_CLASS;
  protected readonly failedTextClass = CONSOLE_FAILED_TEXT_CLASS;
  protected readonly formClass = VENDOR_FORM_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly fieldClass = VENDOR_FIELD_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly actionsClass = VENDOR_ACTIONS_CLASS;

  /** Text for the host's polite live region. */
  readonly announce = output<string>();

  protected readonly rows = signal<readonly BrandAssetRemoval[]>([]);
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);

  /** The row and action the dialog shows. Kept until `(closed)`, so the form does not
   *  vanish while the dialog closes. */
  protected readonly acting = signal<{ vendorId: string; action: HoldAction } | null>(null);
  protected readonly dialogRow = computed(
    () => this.rows().find((r) => r.vendor_id === this.acting()?.vendorId) ?? null,
  );
  protected readonly dialogTitle = computed(() =>
    this.acting()?.action === 'lift'
      ? $localize`:@@admin.brandAssets.form.confirmLift:Lift the hold`
      : $localize`:@@admin.brandAssets.form.confirmHold:Hold the removal`,
  );
  protected readonly reason = signal('');
  protected readonly internalNote = signal('');
  protected readonly reasonError = signal(false);
  protected readonly pending = signal(false);
  protected readonly failedMessage = signal('');
  protected readonly reasonMax = ADMIN_REASON_MAX;
  protected readonly dateFormat = "MMM d, y, HH:mm 'UTC'";

  private readonly reasonInput = viewChild<ElementRef<HTMLTextAreaElement>>('reasonInput');

  constructor() {
    afterNextRender(() => void this.load());
  }

  protected async load(): Promise<void> {
    this.loading.set(true);
    this.loadFailed.set(false);
    try {
      const response = await this.api.listBrandAssetRemovals();
      this.rows.set(response.data);
    } catch {
      this.loadFailed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  protected causeLabel(cause: string | null): string {
    switch (cause) {
      case null:
        return $localize`:@@admin.brandAssets.cause.none:Not recorded`;
      case 'last-seat-revoked':
        return $localize`:@@admin.brandAssets.cause.seatRevoked:Last seat revoked`;
      case 'last-seat-account-erased':
        return $localize`:@@admin.brandAssets.cause.accountErased:Last seat's account erased`;
      case 'banned-seat-granted':
        return $localize`:@@admin.brandAssets.cause.bannedSeat:Seat granted to a banned account`;
      case 'records-returned-to-aeci':
        return $localize`:@@admin.brandAssets.cause.returned:Records returned to AECi`;
      case 'vendor-terminated':
        return $localize`:@@admin.brandAssets.cause.terminated:Vendor terminated`;
      default:
        return cause;
    }
  }

  /** The buttons repeat per row, so each names its company for a screen reader. */
  protected holdLabel(company: string): string {
    return $localize`:@@admin.brandAssets.action.holdLabel:Hold the removal for ${company}:COMPANY:`;
  }

  protected liftLabel(company: string): string {
    return $localize`:@@admin.brandAssets.action.liftLabel:Lift the hold for ${company}:COMPANY:`;
  }

  /** A row's Hold or Lift hold. From the click, never an effect (NG0602). The dialog
   *  opens on its title (the Title-First Dialog Rule). */
  protected open(vendorId: string, action: HoldAction): void {
    this.acting.set({ vendorId, action });
    this.reason.set('');
    this.internalNote.set('');
    this.reasonError.set(false);
    this.failedMessage.set('');
    this.dlg().open();
  }

  /** The row's Hold or Lift hold button. One id in both states (AECI-2112). */
  protected triggerId(vendorId: string): string {
    return 'brand-asset-trigger-' + vendorId;
  }

  /**
   * The dialog has closed and the page is visible again: announce, reload after a
   * write, and put focus back. The CDK returns focus to the opener on a cancel. A write
   * re-renders the row's button, so focus goes to the one id it keeps, else the heading.
   */
  protected async onDialogClosed(result: AdminFormDialogResult): Promise<void> {
    const acting = this.acting();
    this.acting.set(null);
    this.failedMessage.set('');
    if (result.message) this.announce.emit(result.message);
    if (!result.reload || !acting) return;
    await this.load();
    this.refocus([this.triggerId(acting.vendorId), 'admin-brand-assets-heading']);
  }

  private focusAfterRender(id: string): void {
    afterNextRender(() => this.document.getElementById(id)?.focus(), { injector: this.injector });
  }

  protected onReasonInput(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
    if (this.reasonError()) this.reasonError.set(false);
  }

  protected onNoteInput(event: Event): void {
    this.internalNote.set((event.target as HTMLTextAreaElement).value);
  }

  protected async confirm(): Promise<void> {
    const acting = this.acting();
    if (!acting || this.pending()) return;
    const reason = this.reason().trim();
    if (!reason) {
      this.reasonError.set(true);
      this.reasonInput()?.nativeElement.focus();
      return;
    }
    this.pending.set(true);
    this.failedMessage.set('');
    try {
      let message: string;
      if (acting.action === 'hold') {
        await this.api.holdBrandAssets(acting.vendorId, reason, this.internalNote());
        message = $localize`:@@admin.brandAssets.announce.held:Removal held.`;
      } else {
        await this.api.liftBrandAssetHold(acting.vendorId, reason, this.internalNote());
        message = $localize`:@@admin.brandAssets.announce.lifted:Hold lifted.`;
      }
      // The row stays, its button flipped between Hold and Lift hold under one id. The
      // list reloads once the dialog has closed.
      this.pending.set(false);
      this.dlg().finish(message, { reload: true });
    } catch (err) {
      this.pending.set(false);
      this.failedMessage.set(messageForError(err));
      // The disabled confirm drops focus: move it to the refusal (AECI-1994). The
      // dialog renders in the CDK overlay, so the id is looked up on the document.
      this.focusAfterRender('brand-asset-failed-' + acting.vendorId);
    }
  }
}

function messageForError(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    const code = (err.error as { error?: { code?: unknown } } | null)?.error?.code;
    if (code === 'BRAND_ASSETS_NOT_PENDING') {
      return $localize`:@@admin.brandAssets.error.notPending:This company has no removal pending, or it is already held. Reload the page. Nothing was changed.`;
    }
    if (code === 'BRAND_ASSETS_NOT_HELD') {
      return $localize`:@@admin.brandAssets.error.notHeld:This company has no hold to lift. Reload the page. Nothing was changed.`;
    }
    if (err.status === 400) {
      return $localize`:@@admin.brandAssets.error.invalid:Write a reason of up to ${ADMIN_REASON_MAX}:MAX: characters, then try again.`;
    }
    if (err.status === 403) {
      return $localize`:@@admin.brandAssets.error.forbidden:You do not have permission to change this hold.`;
    }
  }
  return $localize`:@@admin.brandAssets.error.failed:Something went wrong. Please try again.`;
}
