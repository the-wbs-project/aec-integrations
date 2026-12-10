import { isPlatformBrowser } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';

import { ApiErrorCode, type MyStackResponse, type StackItem } from '@aeci/shared';

import { Analytics, type StackCounts, type StackSurface } from '../../analytics/analytics';
import { AccountApi } from '../account-api';
import { MY_STACK_ON } from './my-stack-flag';

/**
 * Whether My stack can be used in this browser session.
 *
 *  - `unknown`: nothing asked yet (and always during SSR).
 *  - `loading`: the first read is in flight.
 *  - `off`: the release switch `MY_STACK_ENABLED` is off on this tier
 *    (`MY_STACK_SPEC.md` §1). The page said so (`MY_STACK_ON`, AECI-2474), or the API
 *    answered `404`. Every surface hides the feature.
 *  - `ready`: the list is loaded.
 *  - `failed`: the read failed for another reason (signed out, network, 5xx).
 */
export type StackAvailability = 'unknown' | 'loading' | 'off' | 'ready' | 'failed';

/** How a save ended. `limit` is the 200-product cap (`422 STACK_LIMIT`). */
export type StackSaveOutcome = 'added' | 'limit' | 'off' | 'error';

/**
 * `MyStackStore`: the reader's own My stack, held once per browser session
 * (AECI-2218, `docs/MY_STACK_SPEC.md` §4 to §6).
 *
 * The one place the web app reads and writes the list. The product hero's "Add to my
 * stack", `/account/stack` and the vendor-totals control (`aec-stack-totals-control`)
 * all go through it, and the browse filter (A5) reads {@link hasStack} and
 * {@link listedProductIds} from it.
 *
 * ── PRIVACY ─────────────────────────────────────────────────────────────────
 * Browser only. {@link load} does nothing during SSR, so no list ever reaches a
 * server render or the edge cache (§4.5). Analytics get counts only (§4.4): the store
 * hands `Analytics` an item count and a group count, never an id or a label.
 *
 * ── THE OFF SWITCH ─────────────────────────────────────────────────────────
 * The page says whether the tier's switch is on (`MY_STACK_ON`, AECI-2474). Off,
 * {@link load} sets {@link availability} to `off` and sends no request.
 * As a fallback for a tier whose two Workers briefly disagree, the API answers
 * `404 NOT_FOUND` on every stack route while `MY_STACK_ENABLED` is off on the API.
 * A `404` on the read sets {@link availability} to `off`, and every surface hides.
 * A `404` on a write can also mean the item or group went away, so a write's `404`
 * re-reads the list to tell the two apart.
 *
 * ── THE FIRST-SAVE NOTICE (§6) ─────────────────────────────────────────────
 * A save while `settings.notice_seen_at` is null sets {@link noticeSurface} to the
 * surface that saved. `aec-stack-notice` on that surface renders the notice, then
 * calls {@link markNoticeSeen}. The save itself never waits for it.
 */
@Injectable({ providedIn: 'root' })
export class MyStackStore {
  private readonly api = inject(AccountApi);
  private readonly analytics = inject(Analytics);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  /** The tier's switch, read from the page (`MY_STACK_ON`), never from the API. */
  private readonly switchOn = inject(MY_STACK_ON);

  readonly availability = signal<StackAvailability>('unknown');
  /** The last list the API returned, or `null` before the first read. */
  readonly stack = signal<MyStackResponse | null>(null);

  readonly items = computed<readonly StackItem[]>(() => this.stack()?.items ?? []);
  readonly groups = computed(() => this.stack()?.groups ?? []);
  readonly settings = computed(() => this.stack()?.settings ?? null);

  /** Every product id on the list, listed or not. */
  readonly savedProductIds = computed(() => new Set(this.items().map((i) => i.product.id)));

  /**
   * The product ids that still count: on the list and still in the catalog. A product
   * that left the catalog counts toward nothing (`MY_STACK_SPEC.md` §3).
   */
  readonly listedProductIds = computed(
    () =>
      new Set(
        this.items()
          .filter((i) => i.product.listed)
          .map((i) => i.product.id),
      ),
  );

  /**
   * True when the reader has at least one listed product saved. The browse filter
   * and match count show only then (`MY_STACK_SPEC.md` §13). False while unloaded,
   * off or failed.
   */
  readonly hasStack = computed(
    () => this.availability() === 'ready' && this.listedProductIds().size > 0,
  );

  /** The list's size, for an analytics event. Counts only. */
  readonly counts = computed<StackCounts>(() => ({
    item_count: this.items().length,
    group_count: this.groups().length,
  }));

  /** Where the first-save notice is showing, or `null`. */
  readonly noticeSurface = signal<StackSurface | null>(null);

  private pending: Promise<void> | null = null;
  private noticeMarked = false;

  /**
   * Read the list. Coalesced: concurrent callers share one request. Without `force` a
   * list already read, or a switch already found off, is not read again. Browser only.
   */
  load(force = false): Promise<void> {
    if (!this.isBrowser) return Promise.resolve();
    // The tier's switch is off (AECI-2474): no request, not even a forced one.
    if (!this.switchOn) {
      this.availability.set('off');
      return Promise.resolve();
    }
    if (!force && (this.availability() === 'ready' || this.availability() === 'off')) {
      return Promise.resolve();
    }
    if (this.pending) return this.pending;
    if (this.stack() === null) this.availability.set('loading');
    this.pending = Promise.resolve()
      .then(() => this.api.getStack())
      .then((res) => this.apply(res))
      .catch((err: unknown) => {
        if (isStatus(err, 404)) {
          this.stack.set(null);
          this.availability.set('off');
        } else if (this.stack() === null) {
          this.availability.set('failed');
        }
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  /**
   * Save a product. Shows the first-save notice on `surface` when it has not been
   * shown yet, and records the save in analytics with counts only.
   */
  async save(
    productId: string,
    surface: StackSurface,
    groupId: string | null = null,
  ): Promise<StackSaveOutcome> {
    let res: MyStackResponse;
    try {
      res = await this.write(() => this.api.addStackItem(productId, groupId));
    } catch (err) {
      if (this.availability() === 'off') return 'off';
      if (isStackLimit(err)) return 'limit';
      return 'error';
    }
    const firstSave = res.settings.notice_seen_at === null && !this.noticeMarked;
    if (firstSave) this.noticeSurface.set(surface);
    this.analytics.stackItemAdded({ surface, first_save: firstSave, ...this.counts() });
    return 'added';
  }

  /**
   * Run a write and keep its answer, which is always the whole list. Throws on
   * failure. A `404` re-reads first, so a switched-off feature lands in `off`.
   */
  async write(call: () => Promise<MyStackResponse>): Promise<MyStackResponse> {
    try {
      const res = await call();
      this.apply(res);
      return res;
    } catch (err) {
      if (isStatus(err, 404)) await this.load(true);
      throw err;
    }
  }

  /**
   * Record that the notice was shown (§6). Called by `aec-stack-notice` once it is on
   * screen. Once per session: a failure is left alone, because the API's own stamp is
   * the record and a later save will show the notice again.
   */
  async markNoticeSeen(): Promise<void> {
    if (this.noticeMarked) return;
    this.noticeMarked = true;
    try {
      const res = await this.api.markStackNoticeSeen();
      this.apply(res);
    } catch {
      this.noticeMarked = false;
    }
  }

  /** The surface that showed the notice was left. A notice shows on one surface only. */
  clearNotice(surface: StackSurface): void {
    if (this.noticeSurface() === surface) this.noticeSurface.set(null);
  }

  private apply(res: MyStackResponse): void {
    this.stack.set(res);
    this.availability.set('ready');
  }
}

function isStatus(err: unknown, status: number): boolean {
  return err instanceof HttpErrorResponse && err.status === status;
}

/** The API's `422 STACK_LIMIT` envelope (`API_CONTRACTS.md` §4). */
export function isStackLimit(err: unknown): boolean {
  if (!(err instanceof HttpErrorResponse) || err.status !== 422) return false;
  const body = err.error as { error?: { code?: unknown } } | null;
  return body?.error?.code === ApiErrorCode.STACK_LIMIT;
}
