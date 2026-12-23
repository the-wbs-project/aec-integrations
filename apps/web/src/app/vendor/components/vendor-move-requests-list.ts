import { DatePipe } from '@angular/common';
import { Component, afterNextRender, effect, inject, signal, untracked } from '@angular/core';

import type { VendorIntegrationMoveRequest } from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { AecCard } from '../../shared/card/card';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { IN_TEXT_LINK } from '../integration-detail/integration-detail-styles';
import { moveRequestProductsLine } from '../integration-detail/integration-move-model';
import { VendorApi } from '../vendor-api';
import { VendorPortalStore } from '../vendor-portal-store';

type LoadState = 'idle' | 'loading' | 'loaded' | 'failed';

/**
 * "Integrations you asked us to move" (AECI-2449, `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §4.9.8): the vendor's requests to AEC Integrations to move an integration to another
 * product, on Messages. Every seat of the vendor sees every request.
 *
 * ── WHAT IT SHOWS ───────────────────────────────────────────────────────────
 * Newest first, as `GET /api/vendor/move-requests` returns them: the integration, the
 * product to replace and the new one, the date sent and decided, where the request
 * stands ("Waiting for AEC Integrations", "Moved", "Declined: {reason}", "Withdrawn",
 * "Closed because the integration was retired"), the company's own note, and on a
 * moved request a link to the new public page. It renders nothing when there are no
 * requests, so the page keeps its parts until a vendor sends one. The request is sent,
 * and withdrawn, from the integration page (AECI-2456).
 *
 * ── STAYING CURRENT ─────────────────────────────────────────────────────────
 * Not a cursor scope of its own (`STAGE_2_REALTIME_SPEC.md` §2.3), like the product
 * requests list. A decision writes the vendor's portal row in its batch, so the
 * `notifications` scope moves and the store refetches the feed. This list re-reads
 * whenever the store's feed changes, once it has loaded itself.
 *
 * Read in `afterNextRender`, never during SSR. A failed read shows a retry, as the
 * product requests list does.
 */
@Component({
  selector: 'aec-vendor-move-requests-list',
  imports: [AecButton, AecCard, DatePipe, NewTabIcon],
  host: { class: 'block' },
  template: `
    @if (state() === 'failed') {
      <div class="space-y-2" data-testid="move-requests-failed">
        <p class="text-sm text-(--text-primary)" i18n="@@vendor.moveRequests.failed">
          Could not load the integrations you asked us to move.
        </p>
        <button
          aecButton
          variant="secondary"
          compact
          type="button"
          (click)="reload()"
          i18n="@@vendor.moveRequests.retry"
        >
          Try again
        </button>
      </div>
    } @else if (requests().length > 0) {
      <section
        class="max-w-3xl space-y-3"
        aria-labelledby="vendor-move-requests-heading"
        data-testid="move-requests"
      >
        <h3 id="vendor-move-requests-heading" class="m-0">
          <span
            class="block font-body text-sm font-semibold text-(--text-primary)"
            i18n="@@vendor.moveRequests.heading"
            >Integrations you asked us to move</span
          >
        </h3>
        <ul aecCard class="m-0 list-none divide-y divide-(--border-default) p-0">
          @for (request of requests(); track request.id) {
            <li class="space-y-1 px-6 py-4" [attr.data-request-id]="request.id">
              <div class="text-sm font-semibold text-(--text-primary)">{{ nameOf(request) }}</div>
              <p class="text-xs text-(--text-secondary)">
                <span>{{ productsLine(request) }}</span>
                <span aria-hidden="true"> · </span>
                <ng-container i18n="@@vendor.moveRequests.sent">Sent</ng-container>
                {{ request.created_at | date: 'mediumDate' }}
                @if (request.decided_at; as decided) {
                  <span aria-hidden="true"> · </span>
                  <ng-container i18n="@@vendor.moveRequests.decided">Decided</ng-container>
                  {{ decided | date: 'mediumDate' }}
                }
              </p>
              <p class="max-w-prose text-xs text-(--text-primary)" data-testid="request-status">
                {{ statusLine(request) }}
              </p>
              @if (request.note) {
                <p
                  class="max-w-prose text-xs break-words whitespace-pre-line text-(--text-secondary)"
                  data-testid="request-note"
                >
                  <span class="font-semibold" i18n="@@vendor.moveRequests.note">Your note:</span>
                  {{ request.note }}
                </p>
              }
              @if (request.status === 'moved' && request.pair_path) {
                <p class="text-xs">
                  <a
                    [href]="request.pair_path"
                    target="_blank"
                    rel="noopener"
                    [class]="inTextLink + ' whitespace-nowrap'"
                    data-testid="request-public-page"
                    ><span i18n="@@vendor.moveRequests.public">View its public page</span
                    ><aec-new-tab-icon
                  /></a>
                </p>
              }
            </li>
          }
        </ul>
      </section>
    }
  `,
})
export class VendorMoveRequestsList {
  private readonly api = inject(VendorApi);
  private readonly store = inject(VendorPortalStore);

  protected readonly requests = signal<readonly VendorIntegrationMoveRequest[]>([]);
  protected readonly state = signal<LoadState>('idle');
  /** Drops a response that an overlapping later read has superseded. */
  private seq = 0;

  constructor() {
    afterNextRender(() => void this.reload());

    // A moved `notifications` scope refetches the feed, so a new array here means a
    // decision may have landed. The first run only records the starting value.
    let first = true;
    effect(() => {
      this.store.notifications();
      if (first) {
        first = false;
        return;
      }
      untracked(() => {
        if (this.state() === 'loaded') void this.reload();
      });
    });
  }

  /** Re-read the list. Called on a moved feed, and by the retry. */
  async reload(): Promise<void> {
    const mine = ++this.seq;
    if (this.state() !== 'loaded') this.state.set('loading');
    try {
      const { requests } = await this.api.listMoveRequests();
      if (mine !== this.seq) return;
      this.requests.set(requests);
      this.state.set('loaded');
    } catch {
      if (mine !== this.seq) return;
      // Keep the last good list. Only a list that never loaded shows the retry.
      if (this.requests().length === 0) this.state.set('failed');
    }
  }

  /** The integration's name, or its two products when it has none. */
  protected nameOf(request: VendorIntegrationMoveRequest): string {
    if (request.integration_name) return request.integration_name;
    const from = request.from_product?.name;
    const other = request.unchanged_product?.name;
    if (from && other) {
      return $localize`:@@vendor.moveRequests.pairName:${from}:FROM: and ${other}:OTHER:`;
    }
    return $localize`:@@vendor.moveRequests.unnamed:An integration`;
  }

  /** Shared with the integration page's open request, so the two read alike. */
  protected productsLine(request: VendorIntegrationMoveRequest): string {
    return moveRequestProductsLine(request);
  }

  protected readonly inTextLink = IN_TEXT_LINK;

  protected statusLine(request: VendorIntegrationMoveRequest): string {
    switch (request.status) {
      case 'open':
        return $localize`:@@vendor.moveRequests.status.open:Waiting for AEC Integrations`;
      case 'moved':
        return $localize`:@@vendor.moveRequests.status.moved:Moved`;
      case 'declined': {
        const reason = request.decision_reason ?? '';
        return $localize`:@@vendor.moveRequests.status.declined:Declined: ${reason}:REASON:`;
      }
      case 'withdrawn':
        return $localize`:@@vendor.moveRequests.status.withdrawn:Withdrawn`;
      case 'closed':
        return $localize`:@@vendor.moveRequests.status.closed:Closed because the integration was retired`;
    }
  }
}
