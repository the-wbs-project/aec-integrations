import { DOCUMENT, DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import {
  ADMIN_REASON_MAX,
  ApiErrorCode,
  LITIGATION_HOLD_MATTER_MAX,
  type LitigationHold,
  type LitigationHoldScope,
  type LitigationHoldsResponse,
} from '@aeci/shared';

import { AdminLegalApi } from './admin-legal-api';
import { AecButton } from '../../shared/button/button';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { FIELD_LABEL_CLASS } from '../../shared/form-field/form-field-classes';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';
import { CONSOLE_LABEL_CLASS } from '../console/console-table';
import { AdminRecordPicker, type AdminRecordOption } from '../console/record-picker';
import { LEGAL_CLASSES } from './legal-classes';

/** The message for a failed hold write, in plain words. */
export function holdErrorMessage(error: unknown): string {
  if (error instanceof HttpErrorResponse) {
    const code = (error.error as { error?: { code?: string } } | null)?.error?.code;
    if (error.status === 409 && code === ApiErrorCode.LITIGATION_HOLD_EXISTS) {
      return $localize`:@@admin.legal.holds.error.exists:An open hold already covers this scope. Release it first, or reload.`;
    }
    if (error.status === 409 && code === ApiErrorCode.LITIGATION_HOLD_RELEASED) {
      return $localize`:@@admin.legal.holds.error.released:This hold was already released. Reload.`;
    }
    if (error.status === 404) {
      return $localize`:@@admin.legal.holds.error.notFound:No vendor or hold has that id. Check it and try again.`;
    }
    if (error.status === 400) {
      return $localize`:@@admin.legal.holds.error.invalid:Check the fields and try again. Nothing was saved.`;
    }
    if (error.status === 429) {
      return $localize`:@@admin.legal.holds.error.rateLimited:Too many changes at once. Wait a minute, then try again.`;
    }
  }
  return $localize`:@@admin.legal.holds.error.failed:Something went wrong. Nothing was saved. Try again.`;
}

type Load =
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'ready'; data: LitigationHoldsResponse };

/** What the dialog shows: the place form, or one hold's release form. */
type DialogFor = { mode: 'place' } | { mode: 'release'; hold: LitigationHold };

/**
 * "Litigation holds" on `/admin/legal` (AECI-1638, `ADMIN_PANEL_SPEC.md` §5.22b, ADR 0058).
 * A hold stops the legal retention prune: a vendor hold keeps that vendor's audit,
 * acceptance and grant records and lets every other record go on schedule (ruling 55,
 * AECI-1970), and a global hold keeps everything. Its own component, apart from the publish form and "Who has accepted".
 *
 * The list loads in `afterNextRender`, a read that is never rate-limited. Place and release
 * each need a required reason. AECI-2483: both open in the console's form dialog
 * (`DESIGN.md` "The Detached-Form Rule"), one instance at the section root so a re-read
 * cannot destroy it. A write answers with the hold, the list is re-read, then the dialog
 * closes. The result goes to the section's own polite live region once it has closed.
 */
@Component({
  selector: 'aec-admin-litigation-holds',
  imports: [
    AdminDialogBody,
    AdminFormDialog,
    AdminRecordPicker,
    AecButton,
    AecFormSubmit,
    DatePipe,
    RouterLink,
  ],
  host: { class: 'block' },
  templateUrl: './litigation-holds.html',
})
export class AdminLitigationHolds {
  private readonly api = inject(AdminLegalApi);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();
  private readonly dialog = viewChild.required(AdminFormDialog);

  protected readonly c = LEGAL_CLASSES;
  /** A field's label or a radio group's legend: the Label role. */
  protected readonly labelClass = FIELD_LABEL_CLASS;
  /** A term in a hold's facts. */
  protected readonly dtClass = CONSOLE_LABEL_CLASS;
  protected readonly reasonMax = ADMIN_REASON_MAX;
  protected readonly matterMax = LITIGATION_HOLD_MATTER_MAX;

  protected readonly load = signal<Load>({ state: 'loading' });
  protected readonly liveMessage = signal('');
  protected readonly open = computed(() => {
    const l = this.load();
    return l.state === 'ready' ? l.data.open : [];
  });
  protected readonly released = computed(() => {
    const l = this.load();
    return l.state === 'ready' ? l.data.released : [];
  });
  protected readonly globalOpen = computed(() => this.open().some((h) => h.scope === 'global'));

  // ── The dialog ─────────────────────────────────────────────────────────────
  /** What the dialog shows. Kept until `(closed)`, so the body does not vanish while
   *  the dialog closes. */
  protected readonly dialogFor = signal<DialogFor | null>(null);
  /** The button that opened the dialog: focus goes back to it, or past it if it is gone. */
  private openerId: string | null = null;
  protected readonly dialogTitle = computed(() =>
    this.dialogFor()?.mode === 'release'
      ? $localize`:@@admin.legal.holds.release.title:Release this hold?`
      : $localize`:@@admin.legal.holds.place.title:Place a litigation hold`,
  );
  protected readonly dialogSubtitle = computed(() => {
    const d = this.dialogFor();
    return d?.mode === 'release' ? this.scopeLabel(d.hold) : null;
  });
  protected readonly dialogDescription = computed(() =>
    this.dialogFor()?.mode === 'release'
      ? $localize`:@@admin.legal.holds.release.description:The retention prune resumes on its next run. A new hold brings back nothing the prune deletes in between.`
      : $localize`:@@admin.legal.holds.place.description:The retention prune keeps what the hold covers until the hold is released.`,
  );

  // ── Place form ─────────────────────────────────────────────────────────────
  protected readonly scope = signal<LitigationHoldScope>('vendor');
  /** AECI-1951: the vendor chosen in the type-ahead, not a pasted id. */
  protected readonly vendor = signal<AdminRecordOption | null>(null);
  protected readonly vendorLabel = $localize`:@@admin.legal.holds.place.vendorPicker:Vendor (required)`;
  protected readonly vendorHint = $localize`:@@admin.legal.holds.place.vendorPickerHint:Type the company name, then choose it from the list.`;
  protected readonly vendorRequired = $localize`:@@admin.legal.holds.place.vendorPickerRequired:Choose the vendor.`;
  protected readonly reason = signal('');
  protected readonly matter = signal('');
  protected readonly placeShowErrors = signal(false);
  protected readonly placing = signal(false);
  protected readonly placeError = signal('');

  // ── Release form, one hold at a time ───────────────────────────────────────
  protected readonly releaseReason = signal('');
  protected readonly releaseShowError = signal(false);
  protected readonly releasing = signal(false);
  protected readonly releaseError = signal('');

  constructor() {
    afterNextRender(() => void this.fetch());
  }

  private async fetch(): Promise<void> {
    try {
      const data = await this.api.litigationHolds();
      this.load.set({ state: 'ready', data });
    } catch {
      if (this.load().state !== 'ready') this.load.set({ state: 'error' });
    }
  }

  protected retry(): void {
    this.load.set({ state: 'loading' });
    void this.fetch();
  }

  /** Focus the first of `selectors` rendered in the dialog, tried in order. The body
   *  renders in the overlay on `document.body`, not inside this host. */
  private focus(...selectors: string[]): void {
    afterNextRender(
      () => {
        const root =
          this.document.querySelector<HTMLElement>('[data-testid="admin-hold-dialog"]') ??
          this.host.nativeElement;
        for (const selector of selectors) {
          const target = root.querySelector<HTMLElement>(selector);
          if (target) {
            target.focus();
            return;
          }
        }
      },
      { injector: this.injector },
    );
  }

  protected textOf(event: Event): string {
    return (event.target as HTMLInputElement | HTMLTextAreaElement).value;
  }

  /**
   * The dialog has closed and the page is visible again: announce in the section's
   * region, then focus the opener, or "Place a hold", or the heading. A release removes
   * its card, so its button is gone by now.
   */
  protected onDialogClosed(result: AdminFormDialogResult): void {
    const openerId = this.openerId;
    this.openerId = null;
    this.dialogFor.set(null);
    if (result.message) this.liveMessage.set(result.message);
    this.refocus([openerId, 'admin-hold-place-open', 'admin-legal-holds-h']);
  }

  // ── Place ──────────────────────────────────────────────────────────────────

  protected openPlace(): void {
    this.scope.set('vendor');
    this.vendor.set(null);
    this.reason.set('');
    this.matter.set('');
    this.placeShowErrors.set(false);
    this.placeError.set('');
    this.openerId = 'admin-hold-place-open';
    this.dialogFor.set({ mode: 'place' });
    this.dialog().open();
  }

  protected vendorMissing(): boolean {
    return this.scope() === 'vendor' && !this.vendor();
  }

  protected async submitPlace(): Promise<void> {
    if (this.placing()) return;
    const reason = this.reason().trim();
    if (!reason || this.vendorMissing()) {
      this.placeShowErrors.set(true);
      this.focus('[aria-invalid="true"]');
      return;
    }
    this.placing.set(true);
    this.placeError.set('');
    try {
      const scope = this.scope();
      await this.api.placeHold({
        scope,
        vendor_id: scope === 'vendor' ? (this.vendor()?.id ?? null) : null,
        reason,
        matter_reference: this.matter().trim() || null,
      });
      await this.fetch();
      this.dialog().finish(
        scope === 'global'
          ? $localize`:@@admin.legal.holds.announce.placedGlobal:Global hold placed. The retention prune deletes nothing until it is released.`
          : $localize`:@@admin.legal.holds.announce.placedVendor:Vendor hold placed. That vendor's records are kept. Other records are deleted on schedule.`,
      );
    } catch (error) {
      this.placeError.set(holdErrorMessage(error));
      this.focus('#admin-hold-place-failed');
    } finally {
      this.placing.set(false);
    }
  }

  // ── Release ────────────────────────────────────────────────────────────────

  protected openRelease(hold: LitigationHold): void {
    this.releaseReason.set('');
    this.releaseShowError.set(false);
    this.releaseError.set('');
    this.openerId = `admin-hold-release-open-${hold.id}`;
    this.dialogFor.set({ mode: 'release', hold });
    this.dialog().open();
  }

  protected async submitRelease(hold: LitigationHold): Promise<void> {
    if (this.releasing()) return;
    const reason = this.releaseReason().trim();
    if (!reason) {
      this.releaseShowError.set(true);
      this.focus(`[id="admin-hold-release-${hold.id}"]`);
      return;
    }
    this.releasing.set(true);
    this.releaseError.set('');
    try {
      await this.api.releaseHold(hold.id, reason);
      await this.fetch();
      this.dialog().finish(
        $localize`:@@admin.legal.holds.announce.released:Hold released. The retention prune resumes on its next run.`,
      );
    } catch (error) {
      this.releaseError.set(holdErrorMessage(error));
      this.focus(`[id="admin-hold-release-failed-${hold.id}"]`);
    } finally {
      this.releasing.set(false);
    }
  }

  // ── Renderers ──────────────────────────────────────────────────────────────

  protected scopeLabel(hold: LitigationHold): string {
    if (hold.scope === 'global') {
      return $localize`:@@admin.legal.holds.scope.global:Global: everything is kept`;
    }
    const name = hold.vendor_name ?? hold.vendor_id ?? '';
    return $localize`:@@admin.legal.holds.scope.vendor:Vendor: ${name}:NAME:`;
  }
}
