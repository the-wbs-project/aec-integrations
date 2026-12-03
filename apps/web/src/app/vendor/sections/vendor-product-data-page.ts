import { Component, computed } from '@angular/core';
import { RouterLink } from '@angular/router';

import { RequestTrigger } from '../../requests/request-trigger';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { VendorProductDataEditor } from '../components/vendor-product-data-editor';
import { IN_TEXT_LINK } from '../integration-detail/integration-detail-styles';
import { PORTAL_NOTICE_CLASS } from '../shared/portal-notice';
import { hasProductFamily } from '../vendor-capabilities';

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
 * ── THE §14.7b SEAM ─────────────────────────────────────────────────────────
 * The hidden-row warning (`GET /api/vendor/products/:id/shared-integrations`) and the
 * save-time preview of the rows the list brings in are not built yet. Both belong on
 * this page, below `<aec-vendor-product-data-editor>`, where the template's seam
 * comment sits. They are AECI-2345's second half, after AECI-2344's match function
 * lands.
 */
@Component({
  selector: 'aec-vendor-product-data-page',
  imports: [VendorProductDataEditor, RequestTrigger, NewTabIcon, RouterLink],
  template: `
    @if (product(); as p) {
      <div class="mt-4 space-y-8">
        @if (!family()) {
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
          <!-- Seam (section 14.7b, AECI-2345 second half): the hidden-row warning and
               the save-time preview render here, below the editor. -->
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

  protected readonly noticeClass = PORTAL_NOTICE_CLASS;
  protected readonly linkClass = IN_TEXT_LINK;
}
