import {
  Component,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';

import {
  VENDOR_THREAD_LIST_STATUSES,
  type ListVendorThreadsResponse,
  type VendorThreadListItem,
  type VendorThreadListStatus,
} from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { AecCard } from '../../shared/card/card';
import { AecIcon } from '../../shared/icon/icon';
import { formatDay } from '../integration-detail/integration-detail-model';
import { SEGMENTED_CLASS, segmentClass } from '../shared/portal-segmented';
import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import { VendorPortalStore } from '../vendor-portal-store';

/** One read: a filter and a page. */
interface ThreadsTarget {
  readonly status: VendorThreadListStatus;
  readonly page: number;
}

/** The filter a link asked for (`?status=`), or `all`. An unknown value is `all`. */
function initialStatus(route: ActivatedRoute | null): VendorThreadListStatus {
  const raw = route?.snapshot.queryParamMap.get('status');
  return (VENDOR_THREAD_LIST_STATUSES as readonly string[]).includes(raw ?? '')
    ? (raw as VendorThreadListStatus)
    : 'all';
}

/** Rows per page, as on the Changes page. */
export const VENDOR_THREADS_PAGE_SIZE = 25;

/**
 * `…/threads`, the portal's Discussions list (AECI-1551,
 * `STAGE_2_ATTESTATIONS_SPEC.md` §15.11).
 *
 * One page of `GET /api/vendor/threads`: every private row thread the company is
 * on, open and closed, newest activity first. Each row names the other company and
 * the data row, says when it last moved, whether it is open or closed, and whether
 * AEC Integrations was asked to look. It links to the thread's permanent page,
 * `…/threads/:threadId`. This list is the path to a thread that outlasts the 90-day
 * notification list, and the only one to a thread whose row was deleted.
 *
 * Paging and filtering copy the Changes page (`history/vendor-history-page.ts`),
 * the portal's other paged list, under the same-behavior rule: filter chips above,
 * Previous / Next below, and the filter and page commit only when a read lands. No
 * message text is read here, so nothing is marked read. Each `threadsRevision` tick
 * re-reads the page on screen quietly.
 *
 * AECI-1952 (§6.26): renamed from Conversations to Discussions (ruled 2026-12-16; the
 * path stays `threads`). Each row marks whether it is unread for this seat (a Forest dot
 * and the word "Unread"), and an Unread filter lists only those. Opening a thread writes
 * the seat's read marker, and coming back re-creates this page, which re-reads the list,
 * so the mark is gone. The Overview's unread row opens the page on the Unread filter.
 */
@Component({
  selector: 'aec-vendor-threads-page',
  imports: [AecButton, AecCard, AecIcon, RouterLink],
  host: { class: 'block' },
  template: `
    @if (!enabled()) {
      <!-- AECI-1553: the threads release switch is off. The page is not found and reads nothing. -->
      <section aria-labelledby="vendor-threads-heading" data-vendor-threads-off>
        <h2 id="vendor-threads-heading" class="m-0">
          <span class="block text-(--text-primary)" i18n="@@vendor.threads.off.heading"
            >Page not found</span
          >
        </h2>
        <p
          class="mt-2 max-w-[52ch] text-sm text-(--text-secondary)"
          i18n="@@vendor.threads.off.body"
        >
          This page was not found.
        </p>
      </section>
    } @else {
      <section aria-labelledby="vendor-threads-heading" data-vendor-threads>
        <div class="space-y-2">
          <h2 id="vendor-threads-heading" class="m-0">
            <!-- The global h2 rule sizes it, as on the integration page (AECI-1811). -->
            <span class="block text-(--text-primary)" i18n="@@vendor.threads.heading"
              >Discussions</span
            >
          </h2>
          <p class="text-sm leading-relaxed text-(--text-secondary)" i18n="@@vendor.threads.intro">
            Every private discussion your company has with another company about a data row, open
            and closed, newest first. Only your two companies and AEC Integrations see each one.
          </p>
        </div>

        <!-- The portal's own filter toggles, kept (ruled 2026-11-24), on the segmented
             pressed-toggle track the integrations list uses. -->
        <div
          class="mt-6"
          [class]="segmentedClass"
          role="group"
          [attr.aria-label]="filterLabel"
          data-threads-filter
        >
          @for (s of statuses; track s) {
            <button
              type="button"
              [class]="segmentClass(status() === s)"
              [attr.aria-pressed]="status() === s"
              [attr.data-status]="s"
              (click)="applyStatus(s)"
            >
              @if (status() === s) {
                <aec-icon name="check" decorative [size]="4" />
              }
              {{ statusLabel(s) }}
            </button>
          }
        </div>

        @if (state() === 'failed' && !response()) {
          <div class="mt-6 space-y-2" data-threads-failed>
            <p class="text-sm text-(--text-primary)" role="alert" i18n="@@vendor.threads.failed">
              Could not load your discussions.
            </p>
            <button
              aecButton
              variant="secondary"
              compact
              type="button"
              (click)="reload()"
              i18n="@@vendor.threads.retry"
            >
              Try again
            </button>
          </div>
        } @else if (!response()) {
          <p class="mt-6 text-sm text-(--text-secondary)" i18n="@@vendor.threads.loading">
            Loading discussions…
          </p>
        } @else {
          @if (state() === 'failed') {
            <div
              class="mt-4 flex max-w-[52ch] flex-wrap items-center gap-3 text-sm text-(--text-primary)"
              data-threads-refresh-failed
            >
              <span role="alert" i18n="@@vendor.threads.refreshFailed"
                >Could not refresh the list. It shows what was loaded last.</span
              >
              <button
                aecButton
                variant="secondary"
                compact
                type="button"
                (click)="reload()"
                i18n="@@vendor.threads.retry"
              >
                Try again
              </button>
            </div>
          }

          @if (items().length === 0) {
            <p class="mt-6 max-w-[52ch] text-sm text-(--text-secondary)" data-threads-empty>
              {{ emptyMessage() }}
            </p>
          } @else {
            <ol
              aecCard
              class="mt-6 list-none divide-y divide-(--border-default) p-0"
              [attr.aria-busy]="refreshing() ? 'true' : null"
            >
              @for (item of items(); track item.id) {
                <li
                  class="px-6 py-4"
                  [attr.data-thread-row]="item.id"
                  [attr.data-thread-unread]="item.unread ? '' : null"
                >
                  <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-1">
                    <!-- AECI-1952: an unread row gets a Forest dot before its title, and the
                         word "Unread" leads its status line, so colour is never the only cue. -->
                    <span class="flex min-w-0 items-start gap-2">
                      @if (item.unread) {
                        <span
                          aria-hidden="true"
                          class="mt-1.5 size-2 shrink-0 rounded-full bg-(--accent-primary)"
                          data-thread-unread-dot
                        ></span>
                      }
                      <a
                        [routerLink]="item.id"
                        class="min-w-0 break-words rounded-mark text-t-14 font-semibold text-(--accent-primary) underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
                        data-thread-link
                        >{{ rowTitle(item) }}</a
                      >
                    </span>
                    <time
                      class="shrink-0 text-xs text-(--text-secondary) tabular-nums"
                      [attr.datetime]="item.last_activity_at"
                      >{{ activityLabel(item) }}</time
                    >
                  </div>
                  <p class="mt-1 text-xs text-(--text-secondary)">
                    @if (item.unread) {
                      <span
                        class="font-semibold text-(--accent-primary)"
                        data-thread-unread-label
                        i18n="@@vendor.threads.row.unread"
                        >Unread</span
                      >
                      <span aria-hidden="true"> · </span>
                    }
                    <span class="font-semibold text-(--text-primary)" data-thread-state>{{
                      stateLabel(item)
                    }}</span>
                    <span aria-hidden="true"> · </span>
                    <span i18n="@@vendor.threads.row.count">{item.message_count, plural,
                      =1 {1 message}
                      other {{{ item.message_count }} messages}
                    }</span>
                    @if (item.help_requested_at) {
                      <span aria-hidden="true"> · </span>
                      <span data-thread-help i18n="@@vendor.threads.row.help"
                        >AEC Integrations was asked to look</span
                      >
                    }
                  </p>
                </li>
              }
            </ol>

            @if (pageCount() > 1) {
              <nav class="mt-6 flex items-center gap-3" [attr.aria-label]="pagingLabel">
                <button
                  aecButton
                  variant="secondary"
                  compact
                  type="button"
                  [disabled]="page() <= 1"
                  (click)="goToPage(page() - 1)"
                  i18n="@@vendor.threads.page.prev"
                >
                  Previous
                </button>
                <span class="text-sm text-(--text-secondary)" data-threads-page>{{
                  pageLabel()
                }}</span>
                <button
                  aecButton
                  variant="secondary"
                  compact
                  type="button"
                  [disabled]="page() >= pageCount()"
                  (click)="goToPage(page() + 1)"
                  i18n="@@vendor.threads.page.next"
                >
                  Next
                </button>
              </nav>
            }
          }
        }
      </section>
    }
  `,
})
export class VendorThreadsPage {
  private readonly api = inject(VendorApi);
  private readonly store = inject(VendorPortalStore);
  private readonly announcer = inject(VendorPortalAnnouncer);
  private readonly route = inject(ActivatedRoute, { optional: true });
  /** The threads release switch (AECI-1553, §15.16). Off: not found, and no read. */
  protected readonly enabled = this.store.threadsEnabled;

  protected readonly statuses = VENDOR_THREAD_LIST_STATUSES;
  /** The filter and page of the rows ON SCREEN. They move only when a read lands. */
  protected readonly page = signal(1);
  protected readonly status = signal<VendorThreadListStatus>(initialStatus(this.route));
  protected readonly response = signal<ListVendorThreadsResponse | null>(null);
  protected readonly state = signal<'loading' | 'loaded' | 'failed'>('loading');
  protected readonly refreshing = signal(false);

  /** The read in flight, or the one on screen once it lands or fails. AECI-1952: the
   *  Overview's unread row links here with `?status=unread`, so the page opens on it. */
  private target: ThreadsTarget = { status: initialStatus(this.route), page: 1 };
  /** The read that failed last. "Try again" repeats it. */
  private failedTarget: ThreadsTarget | null = null;
  private ticket = 0;

  protected readonly items = computed(() => this.response()?.data ?? []);
  protected readonly pageCount = computed(() => {
    const r = this.response();
    return r ? Math.max(1, Math.ceil(r.total / r.perPage)) : 1;
  });
  protected readonly pageLabel = computed(
    () =>
      $localize`:@@vendor.threads.page.label:Page ${this.page()}:PAGE: of ${this.pageCount()}:COUNT:`,
  );
  protected readonly pagingLabel = $localize`:@@vendor.threads.page.aria:Discussion pages`;
  protected readonly filterLabel = $localize`:@@vendor.threads.filter.aria:Show discussions`;

  protected readonly emptyMessage = computed(() =>
    this.status() === 'all'
      ? $localize`:@@vendor.threads.empty:No discussions yet. When your company or another company writes about a data row, the discussion shows here.`
      : $localize`:@@vendor.threads.empty.filtered:No discussion matches that filter.`,
  );

  constructor() {
    // Browser only: the list is per-seat data, never part of the cached SSR shell.
    afterNextRender(() => {
      if (this.enabled()) void this.load(this.target, { announce: false });
    });

    // The `threads` cursor moved: re-read the page on screen quietly. The first run
    // is the baseline.
    let seen: number | null = null;
    effect(() => {
      const revision = this.store.threadsRevision();
      if (seen === null) {
        seen = revision;
        return;
      }
      if (revision === seen) return;
      seen = revision;
      untracked(() => {
        if (this.enabled() && this.response()) void this.load(this.target, { announce: false });
      });
    });
  }

  protected statusLabel(status: VendorThreadListStatus): string {
    switch (status) {
      case 'all':
        return $localize`:@@vendor.threads.filter.all:All`;
      case 'open':
        return $localize`:@@vendor.threads.filter.open:Open`;
      case 'closed':
        return $localize`:@@vendor.threads.filter.closed:Closed`;
      case 'unread':
        return $localize`:@@vendor.threads.filter.unread:Unread`;
    }
  }

  protected rowTitle(item: VendorThreadListItem): string {
    const company = item.counterparty.name;
    const data = item.data_object?.name;
    return data
      ? $localize`:@@vendor.threads.row.title:Discussion with ${company}:company: about ${data}:data:`
      : $localize`:@@vendor.threads.row.titleUnnamed:Discussion with ${company}:company: about a data row`;
  }

  protected stateLabel(item: VendorThreadListItem): string {
    return item.closed_at
      ? $localize`:@@vendor.threads.row.closed:Closed`
      : $localize`:@@vendor.threads.row.open:Open`;
  }

  protected activityLabel(item: VendorThreadListItem): string {
    const date = formatDay(item.last_activity_at);
    return $localize`:@@vendor.threads.row.activity:Last activity ${date}:date:`;
  }

  protected applyStatus(status: VendorThreadListStatus): void {
    if (status === this.target.status) return;
    void this.load({ status, page: 1 }, { announce: true });
  }

  protected goToPage(page: number): void {
    const next = Math.min(Math.max(1, page), this.pageCount());
    if (next === this.page() && next === this.target.page) return;
    void this.load({ status: this.status(), page: next }, { announce: true });
  }

  protected reload(): void {
    void this.load(this.failedTarget ?? this.target, { announce: this.response() !== null });
  }

  /** Read one page. A newer read always wins, and the filter and page commit only
   *  with a response, as on the Changes page. */
  private async load(target: ThreadsTarget, { announce }: { announce: boolean }): Promise<void> {
    const ticket = ++this.ticket;
    this.target = target;
    this.failedTarget = null;
    const quiet = this.response() !== null;
    if (quiet) this.refreshing.set(true);
    else this.state.set('loading');
    try {
      const res = await this.api.listThreads(target.page, VENDOR_THREADS_PAGE_SIZE, target.status);
      if (ticket !== this.ticket) return;
      const last = Math.max(1, Math.ceil(res.total / res.perPage));
      if (target.page > last) {
        // The list shrank under us: read the new last page instead.
        void this.load({ status: target.status, page: last }, { announce });
        return;
      }
      this.response.set(res);
      this.status.set(target.status);
      this.page.set(target.page);
      this.state.set('loaded');
      if (announce) this.announcer.announce(this.shownMessage(res));
    } catch {
      if (ticket !== this.ticket) return;
      this.target = { status: this.status(), page: this.page() };
      this.failedTarget = target;
      this.state.set('failed');
    } finally {
      if (ticket === this.ticket) this.refreshing.set(false);
    }
  }

  /** What the portal's one live region says once a filter or page change lands. */
  private shownMessage(res: ListVendorThreadsResponse): string {
    const filter = this.statusLabel(this.status());
    if (res.total === 0) {
      return $localize`:@@vendor.threads.live.empty:${filter}:FILTER:: no discussions to show.`;
    }
    return $localize`:@@vendor.threads.live.shown:${filter}:FILTER:, page ${this.page()}:PAGE: of ${this.pageCount()}:COUNT:.`;
  }

  /** The filter: the segmented pressed-toggle track of the integrations list (AECI-1811). */
  protected readonly segmentedClass = SEGMENTED_CLASS;
  protected readonly segmentClass = segmentClass;
}
