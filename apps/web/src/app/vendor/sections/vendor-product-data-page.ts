import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { PRODUCT_FIELD_CAPABILITIES } from '@aeci/shared/entitlements';

import { RequestTrigger } from '../../requests/request-trigger';
import { AecButton } from '../../shared/button/button';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { VendorDocsLink } from '../components/vendor-docs-link';
import { VendorProductDataEditor } from '../components/vendor-product-data-editor';
import { VendorSharedRows } from '../components/vendor-shared-rows';
import { IN_TEXT_LINK } from '../integration-detail/integration-detail-styles';
import {
  PORTAL_NOTICE_ACTIONS_CLASS,
  PORTAL_NOTICE_BODY_CLASS,
  PORTAL_NOTICE_CLASS,
} from '../shared/portal-notice';
import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import { hasProductFamily, productCan } from '../vendor-capabilities';
import { VendorPortalStore } from '../vendor-portal-store';

import { vendorProductContext } from './vendor-product-context';

/**
 * `…/products/:productSlug/data`: the data a module or a platform holds (AECI-2345,
 * `STAGE_1_5_SPEC.md` §14.7).
 *
 * The product row shows this tab only on a product in a platform family
 * ({@link hasProductFamily}): a module ("Part of {platform}") or a platform (it has
 * modules). A URL typed onto any other product lands here and says why there is no
 * list, without asking the API, which would refuse the write with `no_family`.
 *
 * The relation itself is read-only (ruling 3 on AECI-2340: AECi sets the link). A
 * module shows a "Part of {platform}" line whose correction link opens the shared
 * correction drawer in place, the queue §14.7 names for asking AECi to change it. A
 * platform shows its modules, so its vendor knows whose lists its own list serves.
 *
 * ── §14.7b: WHAT THE LIST DOES ON THE PAGE ──────────────────────────────────
 * On a module, `<aec-vendor-shared-rows>` sits below the editor: the "Through
 * {platform}" count, and a calm notice for each shared row the module's own row to the
 * same partner hid (ruling 10). The editor previews a staged list before Save. Both read
 * `GET /api/vendor/products/:id/shared-integrations`, the public page's own match.
 *
 * ── A LEFTOVER LIST ─────────────────────────────────────────────────────────
 * An unlink leaves the list stored (§14.7a), and the tab stays while one is stored
 * ({@link showsDataTab}). Such a product gets one sentence on why the list does nothing
 * and a button that clears it (`PATCH … { data_object_slugs: [] }`, which the API
 * accepts for a product in no family only while a list is stored).
 */
@Component({
  selector: 'aec-vendor-product-data-page',
  imports: [
    AecButton,
    VendorDocsLink,
    VendorProductDataEditor,
    VendorSharedRows,
    RequestTrigger,
    NewTabIcon,
    RouterLink,
  ],
  template: `
    @if (product(); as p) {
      <!-- The vendor guide's section on this tab, as the Profile tab links its own. -->
      <p class="mb-4"><aec-vendor-docs-link page="editing-profile-and-products" /></p>
      <div class="mt-4 space-y-8">
        @if (!family() && p.data_object_slugs.length > 0) {
          <section
            [class]="noticeClass"
            [attr.aria-labelledby]="'vendor-product-' + p.id + '-leftover'"
            data-testid="data-leftover"
          >
            <h2
              [id]="'vendor-product-' + p.id + '-leftover'"
              i18n="@@vendor.product.data.leftover.heading"
            >
              A data list with no effect
            </h2>
            <p [class]="noticeBodyClass + ' mt-2'" i18n="@@vendor.product.data.leftover.body">
              {{ p.name }} is no longer part of a platform, so the data list still on its record
              does not change its product page. You can clear it.
            </p>
            <div [class]="noticeActionsClass">
              @if (canClear()) {
                <button
                  aecButton
                  variant="secondary"
                  type="button"
                  [disabled]="clearing()"
                  (click)="clearList(p.id)"
                  i18n="@@vendor.product.data.leftover.clear"
                >
                  Clear the list
                </button>
              }
              @if (clearFailed()) {
                <span
                  class="text-(--text-primary)"
                  role="alert"
                  i18n="@@vendor.product.data.leftover.error"
                  >Something went wrong clearing the list. Please try again.</span
                >
              }
            </div>
          </section>
        } @else if (!family()) {
          <p
            [class]="noticeClass + ' max-w-[52ch] text-sm leading-relaxed'"
            data-testid="data-no-family"
          >
            <span i18n="@@vendor.product.data.noFamily"
              >{{ p.name }} is not part of a platform, so it has no data list. Its integrations are
              on its Integrations tab.</span
            >
            {{ ' ' }}
            <a
              routerLink="../integrations"
              [class]="linkClass"
              i18n="@@vendor.product.data.noFamily.link"
              >Open the Integrations tab</a
            >
          </p>
        } @else {
          @if (p.module_of; as platform) {
            <section
              class="rounded-panel border border-(--border-default) bg-(--surface-sunken) p-4"
              data-testid="data-part-of"
              [attr.aria-labelledby]="'vendor-product-' + p.id + '-part-of'"
            >
              <h2
                class="text-(--text-primary)"
                [id]="'vendor-product-' + p.id + '-part-of'"
                i18n="@@vendor.product.data.partOf.heading"
              >
                Part of {{ platform.name }}
              </h2>
              <p
                class="mt-1 max-w-[52ch] text-pretty text-sm leading-relaxed text-(--text-secondary)"
                i18n="@@vendor.product.data.partOf.body"
              >
                {{ p.name }} runs on {{ platform.name }}, so your product page shows the
                {{ platform.name }} integrations that move data it holds. AEC Integrations sets this
                link. If it is wrong,
                <a
                  aecRequestTrigger
                  [entity]="'product'"
                  [kind]="'correction'"
                  [slug]="p.slug"
                  [bodyPrefill]="linkPrefill()"
                  [href]="'/products/' + p.slug + '/correction'"
                  target="_blank"
                  rel="noopener"
                  [class]="linkClass"
                  >request a correction
                  <span class="inline-flex align-middle"><aec-new-tab-icon /></span></a
                >.
              </p>
            </section>
          } @else {
            <section
              class="rounded-panel border border-(--border-default) bg-(--surface-sunken) p-4"
              data-testid="data-modules"
              [attr.aria-labelledby]="'vendor-product-' + p.id + '-modules'"
            >
              <h2
                class="text-(--text-primary)"
                [id]="'vendor-product-' + p.id + '-modules'"
                i18n="@@vendor.product.data.modules.heading"
              >
                Products on {{ p.name }}
              </h2>
              <p
                class="mt-1 max-w-[52ch] text-pretty text-sm leading-relaxed text-(--text-secondary)"
                i18n="@@vendor.product.data.modules.body"
              >
                These products run on {{ p.name }}. Each lists its own data. AEC Integrations sets
                which products these are.
              </p>
              <ul class="mt-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-sm">
                @for (m of p.modules; track m.id) {
                  <li class="text-(--text-primary)">{{ m.name }}</li>
                }
              </ul>
            </section>
          }

          <aec-vendor-product-data-editor [product]="p" />
          @if (p.module_of) {
            <aec-vendor-shared-rows [product]="p" />
          }
        }
      </div>
    }
  `,
  styles: [':host { display: block; }'],
})
export class VendorProductDataPage {
  private readonly ctx = vendorProductContext();
  protected readonly product = computed(() => this.ctx.product());
  protected readonly family = computed(() => {
    const p = this.product();
    return p ? hasProductFamily(p) : false;
  });

  /** Seed text for the correction drawer, so the request says what to change. */
  protected readonly linkPrefill = computed(() => {
    const p = this.product();
    const platform = p?.module_of;
    return p && platform
      ? $localize`:@@vendor.product.data.partOf.prefill:${p.name}:PRODUCT: is listed as part of ${platform.name}:PLATFORM:. That link is wrong because:`
      : null;
  });

  private readonly api = inject(VendorApi);
  private readonly store = inject(VendorPortalStore);
  private readonly announcer = inject(VendorPortalAnnouncer);

  protected readonly clearing = signal(false);
  protected readonly clearFailed = signal(false);
  protected readonly canClear = computed(() =>
    productCan(this.product(), PRODUCT_FIELD_CAPABILITIES.data_object_slugs),
  );

  /** Clear a leftover list: the one write a product in no family may send. */
  protected async clearList(productId: string): Promise<void> {
    this.clearing.set(true);
    this.clearFailed.set(false);
    try {
      const res = await this.api.updateProduct(productId, { data_object_slugs: [] });
      this.store
        .apply('me', (me) =>
          me
            ? {
                ...me,
                products: me.products.map((p) => (p.id === res.product.id ? res.product : p)),
              }
            : me,
        )
        .commit();
      this.announcer.announce(
        $localize`:@@vendor.product.data.leftover.cleared:The data list is cleared.`,
      );
    } catch {
      this.clearFailed.set(true);
    } finally {
      this.clearing.set(false);
    }
  }

  protected readonly noticeClass = PORTAL_NOTICE_CLASS;
  protected readonly noticeBodyClass = PORTAL_NOTICE_BODY_CLASS;
  protected readonly noticeActionsClass = PORTAL_NOTICE_ACTIONS_CLASS;
  protected readonly linkClass = IN_TEXT_LINK;
}
