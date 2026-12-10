import { Injectable, effect, inject, signal, untracked } from '@angular/core';

import type { VendorIntegrationMoveRequest } from '@aeci/shared';

import { VendorApi } from '../vendor-api';
import { VendorPortalStore } from '../vendor-portal-store';

import { openMoveRequestFor } from './integration-move-model';

/**
 * The caller's requests to AEC Integrations to move an integration (AECI-2456,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8, §4.9.10), for one integration page.
 *
 * Provided by `VendorIntegrationDetailPage` in its own `providers`, beside
 * `IntegrationDetailState`. The Settings panel reads it to show an open request with
 * Withdraw in place of the wizard's opener. The wizard writes to it when a request is
 * sent, or when the server says one is already open, so the panel follows without a
 * second read.
 *
 * The read is `GET /api/vendor/move-requests`, the list Messages shows. It is not a
 * cursor scope (`STAGE_2_REALTIME_SPEC.md` §2.3). A decision writes the vendor's portal
 * row, so the `notifications` scope moves, and this re-reads then, as the Messages
 * list does. Read once, on first use, in the browser only.
 */
// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- page-scoped, provided by the detail page
@Injectable()
export class IntegrationMoveRequestsState {
  private readonly api = inject(VendorApi);
  private readonly store = inject(VendorPortalStore);

  private readonly list = signal<readonly VendorIntegrationMoveRequest[]>([]);
  /** The first read has settled, failed or not. */
  readonly loaded = signal(false);
  private started = false;
  private seq = 0;

  constructor() {
    let first = true;
    effect(() => {
      this.store.notifications();
      if (first) {
        first = false;
        return;
      }
      untracked(() => {
        if (this.started) void this.reload();
      });
    });
  }

  /** The caller's open request on this row, or `null`. Reactive on the list. */
  openFor(integrationId: string): VendorIntegrationMoveRequest | null {
    return openMoveRequestFor(this.list(), integrationId);
  }

  /** Start the read once. Called from `afterNextRender` by the panel. */
  ensureLoaded(): void {
    if (this.started) return;
    this.started = true;
    void this.reload();
  }

  async reload(): Promise<void> {
    this.started = true;
    const mine = ++this.seq;
    try {
      const { requests } = await this.api.listMoveRequests();
      if (mine !== this.seq) return;
      this.list.set(requests);
    } catch {
      // Keep the last good list. The send itself is guarded by the server, which
      // answers a second request with the existing one.
    } finally {
      if (mine === this.seq) this.loaded.set(true);
    }
  }

  /** A request the server returned: a new one, a withdrawn one, or the existing one. */
  put(request: VendorIntegrationMoveRequest): void {
    this.seq++;
    this.loaded.set(true);
    this.list.update((all) => [request, ...all.filter((r) => r.id !== request.id)]);
  }

  /** The request with this id, if the list holds it. */
  byId(id: string): VendorIntegrationMoveRequest | null {
    return this.list().find((r) => r.id === id) ?? null;
  }
}
