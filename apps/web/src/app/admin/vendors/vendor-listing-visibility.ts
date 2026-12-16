import { DatePipe } from '@angular/common';
import { Component, computed, input, output, signal, viewChild } from '@angular/core';

import { isHttpsUrl, type AdminListingHideProduct, type AdminVendorDetail } from '@aeci/shared';

import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { listingHideKindLabel } from '../../shared/listing-hide/listing-hide-kind-label';
import { AecButton } from '../../shared/button/button';
import { CONSOLE_CAPTION_CLASS, CONSOLE_LABEL_CLASS } from '../console/console-table';
import { ListingHideForm, type ListingHideMode } from './listing-hide-form';
import { VENDOR_INLINE_LINK_CLASS, VENDOR_PAIRS_CLASS } from './vendor-console-classes';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';

/**
 * "Listing visibility" on the Vendor tab of `/admin/vendors/:id` (AECI-1238,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6, `ADMIN_PANEL_SPEC.md` §5.7).
 *
 * It says whether the company is on the public site, and when it is hidden, since
 * when, why, the vendor's reason, the internal note, the date received and the
 * source. Hide and restore open {@link ListingHideForm} in the console's form dialog
 * (AECI-2483, `DESIGN.md` "The Detached-Form Rule"), never under the card. Its confirm step
 * lists what moves with the company: a hide takes down every joined product not
 * already hidden, and a restore brings back only the products the company's hide
 * took down. A product hidden on its own stays hidden either way.
 *
 * Reads nothing itself: the state is `listing_hide` and `listing_hide_products` on
 * the vendor read. A commit leaves through {@link changed}, and the host refetches.
 * No heading and no live region: `VendorDetail` owns both. The dialog speaks in its
 * own region while open, and the outcome reaches {@link announce} once it has closed.
 */
@Component({
  selector: 'aec-vendor-listing-visibility',
  imports: [AecButton, AdminDialogBody, AdminFormDialog, DatePipe, ListingHideForm, NewTabIcon],
  templateUrl: './vendor-listing-visibility.html',
})
export class VendorListingVisibility {
  private readonly refocus = injectRefocus();

  readonly vendor = input.required<AdminVendorDetail>();
  readonly idPrefix = input.required<string>();

  /** A hide or restore committed, or the listing moved under the operator. The host
   *  refetches the vendor, the products and the audit trail. */
  readonly changed = output<void>();
  /** Text for the host's polite live region. */
  readonly announce = output<string>();

  // AECI-2112: the console's notice and fact recipes (mock-up 14).
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly pairsClass = VENDOR_PAIRS_CLASS;
  protected readonly termClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly inlineLinkClass = VENDOR_INLINE_LINK_CLASS;
  protected readonly kindLabel = listingHideKindLabel;

  /** The action the dialog shows. Kept until `(closed)`, so the form does not vanish
   *  while the dialog closes. */
  protected readonly dialogFor = signal<ListingHideMode | null>(null);
  /** The form's write is in flight: the dialog cannot be dismissed. */
  protected readonly busy = signal(false);

  private readonly dlg = viewChild.required(AdminFormDialog);

  protected readonly hide = computed(() => this.vendor().listing_hide);

  /** https only. The link is rendered as an `href`. */
  protected readonly sourceHref = computed(() => {
    const url = this.hide()?.source_url;
    return url && isHttpsUrl(url) ? url : null;
  });

  /** A hide's impact: the joined products still on the public site. */
  protected readonly willHide = computed<readonly AdminListingHideProduct[]>(() =>
    this.vendor().listing_hide_products.filter((p) => p.hidden_at === null),
  );
  /** A restore's impact: the products the company's hide took down. */
  protected readonly willRestore = computed<readonly AdminListingHideProduct[]>(() =>
    this.vendor().listing_hide_products.filter((p) => p.hidden_with_vendor),
  );
  /** Products with their own hide. Neither write touches them. */
  protected readonly hiddenOnOwn = computed(
    () =>
      this.vendor().listing_hide_products.filter(
        (p) => p.hidden_at !== null && !p.hidden_with_vendor,
      ).length,
  );

  protected triggerId(): string {
    return `${this.idPrefix()}-listing-visibility-action`;
  }

  /** Names the company, as the Products tab's dialog names the product. */
  protected readonly dialogTitle = computed(() => {
    const name = this.vendor().company_name;
    return this.dialogFor() === 'restore'
      ? $localize`:@@admin.listingVisibility.dialog.restoreTitle:Restore ${name}:COMPANY: to the public site`
      : $localize`:@@admin.listingVisibility.dialog.hideTitle:Hide ${name}:COMPANY: from the public site`;
  });

  /** From the opener's click, never an effect (NG0602). */
  protected open(mode: ListingHideMode): void {
    this.busy.set(false);
    this.dialogFor.set(mode);
    this.dlg().open();
  }

  protected close(): void {
    this.dlg().close();
  }

  protected onDone(mode: ListingHideMode): void {
    this.busy.set(false);
    this.dlg().finish(
      mode === 'hide'
        ? $localize`:@@admin.listingVisibility.announce.hidden:Listing hidden. The company and its products are off the public site, and the vendor was told.`
        : $localize`:@@admin.listingVisibility.announce.restored:Listing restored. The company is back on the public site, and the vendor was told.`,
      { reload: true },
    );
  }

  /** The listing moved under the operator: close, announce, and have the host refetch. */
  protected onStale(message: string): void {
    this.busy.set(false);
    this.dlg().finish(message, { reload: true });
  }

  /** The page is visible again: announce, refetch, and put focus back on the opener. The
   *  opener keeps its id in both states, so it survives the refetch that flips it. */
  protected onDialogClosed(result: AdminFormDialogResult): void {
    this.dialogFor.set(null);
    this.busy.set(false);
    if (result.message) this.announce.emit(result.message);
    if (result.reload) this.changed.emit();
    this.refocus([this.triggerId()]);
  }
}
