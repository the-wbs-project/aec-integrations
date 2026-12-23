import { isPlatformBrowser } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, Injector, PLATFORM_ID, computed, inject, signal } from '@angular/core';

import { ApiErrorCode, type MyStackResponse, type StackItem } from '@aeci/shared';

import { Analytics, type StackCounts, type StackSurface } from '../../analytics/analytics';
import { AuthService } from '../../auth/auth.service';
import { hasLiveSession } from '../../auth/session-recovery';
import { SessionStatus } from '../../auth/session-status';
import { AccountApi } from '../account-api';
import { MY_STACK_ON } from './my-stack-flag';
import { stackFailureOf, type StackFailure } from './stack-failure';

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

/**
 * How a save ended. `added`, or `off` (the switch went off and every surface hides), or
 * one of the {@link StackFailure} kinds: `limit` is the 200-product cap
 * (`422 STACK_LIMIT`), `stale` a group another tab deleted, `session` a session that
 * ended, `rate` the write limiter.
 */
export type StackSaveOutcome = 'added' | 'off' | StackFailure;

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
 * ── A FAILED WRITE (AECI-2551) ─────────────────────────────────────────────
 * A failure that says this page's copy is out of date re-reads the list before it
 * throws, so counts, groups and the add box show what the server holds: `404` (an item
 * or group another tab removed), `409` (a group name another tab took) and `422` (a cap
 * another tab filled). Each surface then shows one plain sentence (`stack-failure.ts`).
 *
 * A `401` follows the authenticated reads' rule (`auth/session-recovery.ts`, AECI-954):
 * ask the browser to repair its session, and retry once when one survives. A `401`
 * comes from `requireAuth()`, before any write, so the retry cannot write twice. When
 * no session survives, {@link sessionEnded} turns on, the header shows "Sign in"
 * (`SessionStatus.markSignedOut`), and every surface shows `aec-stack-session-ended`
 * in place of "Try again". A retry that still answers `401` is a plain failure: signing
 * in again would not fix it (the loop the AECI-954 header names).
 *
 * ── THE FIRST-SAVE NOTICE (§6) ─────────────────────────────────────────────
 * A save while `settings.notice_seen_at` is null opens the notice ({@link noticeOpen})
 * and records the surface that saved ({@link noticeSurface}). `aec-stack-notice`
 * renders it wherever it sits, then calls {@link markNoticeSeen}. The save itself never
 * waits for it.
 *
 * The notice stays open until the reader presses "Got it" (AECI-2508, ruling 11):
 * across pages in this tab through {@link noticeOpen}, and across reloads through one
 * local-storage flag ({@link STACK_NOTICE_OPEN_KEY}, the value `'1'`). The flag is
 * written once the API has stamped `notice_seen_at`, read back only for a list whose
 * `notice_seen_at` is set, and removed by {@link dismissNotice}. It holds no id and is
 * never sent anywhere. "Got it" records nothing on the server: `notice_seen_at`
 * already says the notice was shown.
 */
@Injectable({ providedIn: 'root' })
export class MyStackStore {
  private readonly api = inject(AccountApi);
  private readonly injector = inject(Injector);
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

  /**
   * True once a request found the session over and the browser could not repair it
   * (AECI-2551). Every surface then shows `aec-stack-session-ended`. A full page load
   * after sign-in starts a new store, so nothing resets it.
   */
  readonly sessionEnded = signal(false);

  /** Where the first-save notice was opened, or `null`. */
  readonly noticeSurface = signal<StackSurface | null>(null);

  /**
   * True while the first-save notice is open: from the first save until "Got it"
   * (AECI-2508). Every surface that holds an `aec-stack-notice` shows it.
   */
  readonly noticeOpen = signal(false);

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
      .then(() => this.withSession(() => this.api.getStack()))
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
      return this.failureOf(err);
    }
    const firstSave = res.settings.notice_seen_at === null && !this.noticeMarked;
    if (firstSave) {
      this.noticeSurface.set(surface);
      this.noticeOpen.set(true);
    }
    this.analytics.stackItemAdded({ surface, first_save: firstSave, ...this.counts() });
    return 'added';
  }

  /**
   * Run a write and keep its answer, which is always the whole list. Throws on
   * failure. A `401` goes through {@link withSession}. A `404`, `409` or `422` re-reads
   * the list first (AECI-2551): a switched-off feature lands in `off`, and otherwise
   * the page shows what the server holds.
   */
  async write(call: () => Promise<MyStackResponse>): Promise<MyStackResponse> {
    try {
      const res = await this.withSession(call);
      this.apply(res);
      return res;
    } catch (err) {
      if (isStatus(err, 404) || isStatus(err, 409) || isStatus(err, 422)) {
        await this.load(true);
      }
      throw err;
    }
  }

  /**
   * Run a request under the session rule (AECI-954, AECI-2551). A `401` asks the
   * browser to repair its session. When one survives, the request runs once more and
   * its answer or error stands. When none does, {@link sessionEnded} turns on, the
   * header shows "Sign in", and the `401` is thrown. Reads and the download use it too.
   */
  async withSession<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (!isStatus(err, 401) || !this.isBrowser) throw err;
      if (await hasLiveSession(this.injector.get(AuthService))) return call();
      this.sessionEnded.set(true);
      this.injector.get(SessionStatus).markSignedOut();
      throw err;
    }
  }

  /** The kind of a failed write, for the shared wording (`stack-failure.ts`). */
  failureOf(err: unknown): StackFailure {
    return stackFailureOf(err, this.sessionEnded());
  }

  /**
   * Record that the notice was shown (§6). Called by `aec-stack-notice` once it is on
   * screen. Once per session: a failure is left alone, because the API's own stamp is
   * the record and a later save will show the notice again.
   */
  async markNoticeSeen(): Promise<void> {
    if (this.noticeMarked) return;
    // Already recorded: a notice reopened after a reload sends nothing again.
    if (this.settings()?.notice_seen_at) return;
    this.noticeMarked = true;
    try {
      const res = await this.api.markStackNoticeSeen();
      // Keep it open across a reload until "Got it" (AECI-2508). Only once the stamp
      // has landed: a notice the API never recorded shows again on the next save.
      if (this.noticeOpen()) writeNoticeFlag(true);
      this.apply(res);
    } catch {
      this.noticeMarked = false;
    }
  }

  /** "Got it" (AECI-2508): close the notice on every surface, and forget the flag. */
  dismissNotice(): void {
    this.noticeOpen.set(false);
    this.noticeSurface.set(null);
    writeNoticeFlag(false);
  }

  /**
   * Remove a product from the list: every item that holds it, in every group
   * (AECI-2508, the product hero's toggle). Resolves to the items removed, so the
   * caller can undo by saving each one again. Throws when a removal fails. Counts
   * only go to analytics.
   */
  async removeProduct(productId: string): Promise<StackItem[]> {
    const items = this.items().filter((i) => i.product.id === productId);
    for (const item of items) {
      await this.removeItem(item.id);
    }
    if (items.length > 0) {
      this.analytics.stackEdited({ change: 'item_removed', ...this.counts() });
    }
    return items;
  }

  /**
   * Remove one saved item. A `404` whose re-read shows the item gone is a removal
   * another tab already made (AECI-2551): the reader asked for it gone, and it is, so
   * it resolves. Any other failure throws.
   */
  async removeItem(itemId: string): Promise<void> {
    try {
      await this.write(() => this.api.removeStackItem(itemId));
    } catch (err) {
      const gone =
        isStatus(err, 404) &&
        this.availability() === 'ready' &&
        !this.items().some((i) => i.id === itemId);
      if (!gone) throw err;
    }
  }

  /** Move one saved item to a group, or to "no group" with `null` (AECI-2508). */
  async moveItem(itemId: string, groupId: string | null): Promise<void> {
    await this.write(() => this.api.moveStackItem(itemId, groupId));
    this.analytics.stackEdited({ change: 'item_moved', ...this.counts() });
  }

  private apply(res: MyStackResponse): void {
    this.stack.set(res);
    this.availability.set('ready');
    // A reload while the notice was open opens it again (AECI-2508). Only for a list
    // whose notice was recorded as shown.
    if (!this.noticeOpen() && res.settings.notice_seen_at !== null && readNoticeFlag()) {
      this.noticeOpen.set(true);
    }
  }
}

/**
 * The local-storage key that keeps the first-save notice open across reloads until
 * "Got it" (AECI-2508). The value is `'1'`. Not an identifier, and never sent to us.
 */
export const STACK_NOTICE_OPEN_KEY = 'aeci.myStack.noticeOpen';

function readNoticeFlag(): boolean {
  try {
    return globalThis.localStorage?.getItem(STACK_NOTICE_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeNoticeFlag(open: boolean): void {
  try {
    if (open) globalThis.localStorage?.setItem(STACK_NOTICE_OPEN_KEY, '1');
    else globalThis.localStorage?.removeItem(STACK_NOTICE_OPEN_KEY);
  } catch {
    // Storage blocked: the notice still stays open for this tab.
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
