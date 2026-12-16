import { isPlatformBrowser } from '@angular/common';
import { Component, PLATFORM_ID, computed, effect, inject, input, signal } from '@angular/core';

import type { VendorProduct, VendorSharedIntegrationsResponse } from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { IN_TEXT_LINK } from '../integration-detail/integration-detail-styles';
import {
  AecPortalNotice,
  PORTAL_NOTICE_BODY_CLASS,
  PORTAL_NOTICE_LIST_CLASS,
} from '../shared/portal-notice';
import { VendorApi } from '../vendor-api';

/**
 * The "Through {platform}" lane of a module, as its vendor sees it (AECI-2345,
 * `STAGE_1_5_SPEC.md` §14.7b): one line with the lane's count, then a warning for each
 * row ruling 10 hid because the module already has its own row to the same partner.
 *
 * The warning is the portal's calm notice (`aecPortalNotice`): it states a fact and
 * asks the vendor to check that the two rows agree. Nothing is wrong yet, so it has no
 * status colour and no `role="alert"`. Each item names the partner, the hidden row, the
 * record it is filed on, and the vendor's own row that hides it, with a link to each
 * pair page.
 *
 * Read from `GET /api/vendor/products/:id/shared-integrations`, which runs the public
 * page's own match, so the two cannot disagree. Display only and outside the live
 * cursor: it reloads when the product's stored list changes (a save here), not on a
 * timer. Browser-only, as every portal read is.
 */
@Component({
  selector: 'aec-vendor-shared-rows',
  imports: [AecButton, AecPortalNotice, NewTabIcon],
  template: `
    @if (failed()) {
      <div class="flex flex-wrap items-center gap-3">
        <p class="text-sm text-(--text-primary)" i18n="@@vendor.sharedRows.loadError">
          Could not load the integrations shared through the platform.
        </p>
        <button
          aecButton
          variant="secondary"
          compact
          type="button"
          (click)="load()"
          i18n="@@vendor.sharedRows.retry"
        >
          Try again
        </button>
      </div>
    } @else if (data(); as d) {
      @if (d.platform; as platform) {
        <p
          class="max-w-[52ch] text-sm leading-relaxed text-pretty text-(--text-secondary)"
          data-testid="shared-rows-count"
        >
          {{ countLine(d.shown.length, platform.name) }}
        </p>
        @if (d.hidden.length > 0) {
          <section
            aecPortalNotice
            class="mt-6"
            [attr.aria-labelledby]="headingId()"
            data-testid="shared-rows-hidden"
          >
            <h2 [id]="headingId()" i18n="@@vendor.sharedRows.hidden.heading">
              Hidden by your own integrations
            </h2>
            <p [class]="bodyClass + ' mt-2'" i18n="@@vendor.sharedRows.hidden.body">
              Your page already lists an integration with each partner below, so the matching
              integration filed on {{ platform.name }} does not show under "Through
              {{ platform.name }}". Check that the two rows agree.
            </p>
            <ul [class]="listClass + ' mt-4'">
              @for (row of d.hidden; track row.id) {
                <li data-testid="shared-rows-hidden-item">
                  <span class="font-semibold">{{ row.partner.name }}:</span>
                  {{ hiddenLine(row.name, row.filed_on.name, row.via?.name ?? null) }}
                  <a
                    [href]="pairHref(row.filed_on.slug, row.partner.slug)"
                    target="_blank"
                    rel="noopener"
                    [class]="linkClass"
                    i18n="@@vendor.sharedRows.hidden.hiddenLink"
                    >See the hidden row
                    <span class="inline-flex align-middle"><aec-new-tab-icon /></span
                  ></a>
                  {{ ' ' }}
                  <a
                    [href]="pairHref(product().slug, row.partner.slug)"
                    target="_blank"
                    rel="noopener"
                    [class]="linkClass"
                    i18n="@@vendor.sharedRows.hidden.ownLink"
                    >See your row <span class="inline-flex align-middle"><aec-new-tab-icon /></span
                  ></a>
                </li>
              }
            </ul>
          </section>
        }
      }
    }
  `,
  styles: [':host { display: block; }'],
})
export class VendorSharedRows {
  private readonly api = inject(VendorApi);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  /** A module the vendor owns. The read answers `platform: null` for anything else. */
  readonly product = input.required<VendorProduct>();

  protected readonly data = signal<VendorSharedIntegrationsResponse | null>(null);
  protected readonly failed = signal(false);

  protected readonly headingId = computed(() => `vendor-product-${this.product().id}-hidden-rows`);
  protected readonly bodyClass = PORTAL_NOTICE_BODY_CLASS;
  protected readonly listClass = PORTAL_NOTICE_LIST_CLASS;
  protected readonly linkClass = IN_TEXT_LINK;

  /** What the read depends on: the product and its stored list. A save changes the
   *  list, so the lane and the warnings re-read then. */
  private readonly key = computed(
    () => `${this.product().id}:${[...this.product().data_object_slugs].sort().join(',')}`,
  );

  constructor() {
    effect(() => {
      this.key();
      if (this.browser) void this.load();
    });
  }

  /** Bumped per request, so a late answer for an older list is dropped. */
  private seq = 0;

  protected async load(): Promise<void> {
    const seq = ++this.seq;
    this.failed.set(false);
    try {
      const res = await this.api.getSharedIntegrations(this.product().id);
      if (seq === this.seq) this.data.set(res);
    } catch {
      if (seq === this.seq) this.failed.set(true);
    }
  }

  protected countLine(count: number, platform: string): string {
    return count === 1
      ? $localize`:@@vendor.sharedRows.count.one:1 integration shows on your product page under "Through ${platform}:PLATFORM:".`
      : $localize`:@@vendor.sharedRows.count.other:${count}:COUNT: integrations show on your product page under "Through ${platform}:PLATFORM:".`;
  }

  /**
   * One hidden row. A connector-delivered pair names its connector, because only the
   * module's own row through that connector hides it (AECI-2407, ruled 2026-12-07).
   */
  protected hiddenLine(rowName: string, filedOn: string, connector: string | null): string {
    if (connector !== null) {
      return $localize`:@@vendor.sharedRows.hidden.item.via:"${rowName}:ROW:", filed on ${filedOn}:FILED_ON:, is hidden because your own row with this partner through ${connector}:CONNECTOR: shows instead.`;
    }
    return $localize`:@@vendor.sharedRows.hidden.item:"${rowName}:ROW:", filed on ${filedOn}:FILED_ON:, is hidden because your own row with this partner shows instead.`;
  }

  /** The public pair page of a record and a partner (ruling 11). */
  protected pairHref(recordSlug: string, partnerSlug: string): string {
    return `/products/${recordSlug}/integrations/${partnerSlug}`;
  }
}
