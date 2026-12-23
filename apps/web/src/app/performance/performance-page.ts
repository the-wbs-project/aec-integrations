import {
  Component,
  ElementRef,
  LOCALE_ID,
  ViewEncapsulation,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';

import type { CrawlGroup, VendorPerformanceResponse } from '@aeci/shared/api/vendor-performance';

import { AecButton } from '../shared/button/button';
import { AecIcon } from '../shared/icon/icon';
import { PerformanceActivity } from './performance-activity';
import { PerformanceAttention } from './performance-attention';
import { PERF_CARD } from './performance-classes';
import { PerformanceDefinitions } from './performance-definitions';
import { type PerformanceMode, PerformanceDiscovery } from './performance-discovery';
import {
  cleanQuery,
  firstFullReportDay,
  formatDay,
  isFirstUse,
  isZeroActivity,
  sameQuery,
} from './performance-format';
import { PerformanceHeading } from './performance-heading';
import { PerformanceLive } from './performance-live';
import { PerformanceNotes } from './performance-notes';
import { PerformancePairsTable } from './performance-pairs-table';
import { PerformanceProductsTable } from './performance-products-table';
import { performanceFloorWording } from './performance-floor-wording';
import { PerformanceScope } from './performance-scope';
import {
  PERFORMANCE_SOURCE,
  PERFORMANCE_TODAY,
  PerformanceNoEntitlementError,
  PerformanceSessionError,
  type PerformanceQuery,
  type PerformanceTableKind,
} from './performance-source';

let nextPageId = 0;

type Phase = 'loading' | 'ready' | 'failed' | 'noent';

/**
 * `<aec-performance-page>`: the vendor Performance page (AECI-941,
 * `docs/VENDOR_PERFORMANCE_SPEC.md` §5, wireframes in
 * `docs/design/mockups/vendor-performance-2026-12/`).
 *
 * ── ONE COMPONENT, TWO MOUNTS ───────────────────────────────────────────────
 * The admin Insights tab mounts it now in `mode="operator"`; the vendor route mounts it at
 * the handoff in `mode="vendor"`. It reads only through `PERFORMANCE_SOURCE`, never
 * `VendorPortalStore` and never the admin API services, so it holds no dependency on
 * either host. The filters are a two-way `query`, so a host can mirror them into its URL.
 *
 * ── THE FIVE RULED DIFFERENCES ──────────────────────────────────────────────
 * Operator mode adds an opening note that names them, then: exact counts with a text
 * marker in floored cells, and their totals; the "What is in Other" table in an
 * "Operator only" box; suggestions as plain text; why a row is off the public site; the
 * top search phrases, in an "Operator only" box. Everything else is the vendor page.
 * Vendor mode never renders the Other breakdown, a floored number or a breakdown total,
 * even if a payload carried one, and the vendor reader never sends them.
 *
 * ── STATES (§5.3) ───────────────────────────────────────────────────────────
 * Loading (skeletons in the report layout), valid zero (the normal launch state: no chart
 * and no product table, one profile action, crawls still shown), first use, small sample,
 * partial failure (a failed section keeps any figures it had, with their time, and a
 * retry), degraded days, search not connected or stale, long history, and the
 * no-entitlement state, vendor mode only.
 *
 * Fetches are browser-only, like the rest of the admin console, and a generation counter
 * drops a summary that answers after a newer filter change.
 */
@Component({
  selector: 'aec-performance-page',
  imports: [
    AecButton,
    AecIcon,
    PerformanceActivity,
    PerformanceAttention,
    PerformanceDefinitions,
    PerformanceDiscovery,
    PerformanceHeading,
    PerformanceNotes,
    PerformancePairsTable,
    PerformanceProductsTable,
    PerformanceScope,
  ],
  providers: [PerformanceLive],
  host: { class: 'block' },
  encapsulation: ViewEncapsulation.None,
  styles: [
    `
      @media print {
        aec-performance-page [data-perf-noprint] {
          display: none !important;
        }
        aec-performance-page [data-perf-section],
        aec-performance-page [data-perf-block],
        aec-performance-page [data-perf-card] {
          break-inside: avoid;
        }
        aec-performance-page [role='region'] {
          overflow: visible !important;
          max-height: none !important;
        }
        aec-performance-page table {
          min-width: 0 !important;
        }
      }
    `,
  ],
  template: `
    <div
      class="grid gap-8"
      [attr.aria-busy]="phase() === 'loading' ? 'true' : null"
      data-performance-page
      [attr.data-mode]="mode()"
    >
      @if (liveRegion()) {
        <p class="sr-only" role="status" aria-live="polite">{{ live.message() }}</p>
      }

      @if (mode() === 'operator') {
        <section
          class="flex items-start gap-3 rounded-control border border-(--border-strong) bg-(--accent-warm) p-4 text-t-14 text-(--text-primary)"
          i18n-aria-label="@@performance.operator.aria"
          aria-label="About this tab"
          data-perf-operator-banner
        >
          <span class="inline-flex mt-0.5 shrink-0"
            ><aec-icon name="eye" decorative [size]="5"
          /></span>
          <div class="min-w-0">
            <p class="m-0">
              <strong i18n="@@performance.operator.lead"
                >This is the Performance page {{ subjectName() }} will see,</strong
              >&ngsp;
              <span i18n="@@performance.operator.bodyFive"
                >built from the same data. Five things differ here:</span
              >
            </p>
            <ul class="m-0 mt-2 list-disc ps-5">
              <li>{{ floor.operatorDiff }}</li>
              <li i18n="@@performance.operator.diff2">
                You see what is inside the "Other" crawler line. The vendor sees only its count.
              </li>
              <li i18n="@@performance.operator.diff3">
                Suggestions under "Worth a look" are plain text here. The vendor gets them as links.
              </li>
              <li i18n="@@performance.operator.diff4">
                Rows not on the public site say why here. The vendor sees only the ones it took off
                itself, with no reason.
              </li>
              <li i18n="@@performance.operator.diff5">
                You see the top search phrases. The vendor sees none.
              </li>
            </ul>
          </div>
        </section>
      }

      <header>
        <aec-perf-heading [level]="headingLevel()" look="title" [headingId]="idPrefix + '-h'"
          ><span i18n="@@performance.title">Performance</span></aec-perf-heading
        >
        <p class="m-0 mt-2 max-w-measure text-t-16 text-(--text-secondary)">
          <span i18n="@@performance.lead"
            >What attention your listings received and what visitors did next. Your own counts only,
            never compared with other companies.</span
          >&ngsp;
          @if (phase() !== 'noent') {
            <a
              [href]="'#' + idPrefix + '-defs'"
              (click)="jumpToDefinitions($event)"
              class="ms-1 rounded-mark text-(--accent-primary) underline underline-offset-3 hover:text-(--accent-primary-hover)"
              data-perf-noprint
              i18n="@@performance.howWeCount"
              >How we count</a
            >
          }
        </p>
      </header>

      @switch (phase()) {
        @case ('noent') {
          <section
            [class]="card"
            class="flex items-start gap-4"
            [attr.aria-labelledby]="idPrefix + '-ne-h'"
            data-perf-noent
          >
            <span class="mt-1 inline-flex shrink-0 text-(--text-secondary)"
              ><aec-icon name="lock" decorative [size]="6"
            /></span>
            <div class="min-w-0">
              <aec-perf-heading
                [level]="headingLevel() + 1"
                look="section"
                [headingId]="idPrefix + '-ne-h'"
                ><span i18n="@@performance.noent.heading"
                  >Performance is not part of your plan</span
                ></aec-perf-heading
              >
              @if (noentConnector()) {
                <p
                  class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)"
                  i18n="@@performance.noent.connector"
                >
                  Performance reports on product listings: the pages buyers open to read about a
                  product and its integrations. Your account holds a connector catalog only, so
                  there is no product listing to report on.
                </p>
                <p
                  class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)"
                  i18n="@@performance.noent.connectorStay"
                >
                  Your catalog and its integrations stay as they are in the rest of the portal.
                </p>
              } @else {
                <p
                  class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)"
                  i18n="@@performance.noent.body"
                >
                  Performance shows the views, clicks and crawls your listings receive. Your
                  listings, your portal and your place in search results do not depend on it.
                </p>
              }
              <div class="mt-4 flex flex-wrap items-center gap-4">
                @if (!noentConnector() && plansHref()) {
                  <a
                    aecButton
                    variant="secondary"
                    [href]="plansHref()"
                    i18n="@@performance.noent.plans"
                    >See plans</a
                  >
                }
                @if (overviewHref()) {
                  <a
                    [href]="overviewHref()"
                    class="rounded-mark text-t-14 font-semibold text-(--accent-primary) underline underline-offset-3"
                    i18n="@@performance.noent.overview"
                    >Go to Vendor Overview</a
                  >
                }
              </div>
            </div>
          </section>
        }
        @case ('failed') {
          <div
            [class]="card"
            class="grid justify-items-start gap-4"
            role="alert"
            data-perf-failed="report"
          >
            <p class="m-0 text-t-16 font-semibold text-(--text-primary)">
              <span i18n="@@performance.failedReport">The report did not load.</span>
              @if (failedSession()) {
                &ngsp;<span i18n="@@performance.failedSession">Your session may have expired.</span>
              }
            </p>
            <button
              aecButton
              variant="secondary"
              type="button"
              (click)="reload()"
              i18n="@@performance.retry"
            >
              Try again
            </button>
          </div>
        }
        @default {
          <aec-perf-scope
            [level]="headingLevel() + 1"
            [idPrefix]="idPrefix"
            [query]="currentQuery()"
            [today]="today()"
            [report]="report()"
            [loading]="loading()"
            (queryChange)="setQuery($event)"
            (announce)="live.announce($event)"
          />

          @if (loading()) {
            <p class="sr-only" i18n="@@performance.loading">Loading the report.</p>
          } @else if (report(); as r) {
            <aec-perf-notes [notes]="r.notes" [mode]="mode()" />
          }

          @if (!loading() && firstUseDay(); as day) {
            <section [class]="card" [attr.aria-labelledby]="idPrefix + '-first-h'" data-perf-first>
              <aec-perf-heading
                [level]="headingLevel() + 1"
                look="section"
                [headingId]="idPrefix + '-first-h'"
                ><span i18n="@@performance.first.heading"
                  >Your first full report is ready on {{ day.ready }}</span
                ></aec-perf-heading
              >
              <p
                class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)"
                i18n="@@performance.first.body"
              >
                We started measuring your listings on {{ day.started }}. Until there are 30 complete
                days, this page shows the days so far, with no comparison.
              </p>
            </section>
          }

          @if (zero()) {
            <section [class]="card" [attr.aria-labelledby]="idPrefix + '-z-h'" data-perf-zero>
              <aec-perf-heading
                [level]="headingLevel() + 1"
                look="section"
                [headingId]="idPrefix + '-z-h'"
                ><span i18n="@@performance.zero.heading"
                  >No recorded activity by people in this period</span
                ></aec-perf-heading
              >
              <p class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)">{{ zeroText() }}</p>
              <p
                class="m-0 mt-2 max-w-measure text-t-14 text-(--text-primary)"
                i18n="@@performance.zero.profile"
              >
                A complete profile gives a reader more to go on when they find you.
              </p>
              @if (mode() === 'vendor') {
                @if (profileHref()) {
                  <a
                    aecButton
                    variant="secondary"
                    class="mt-4"
                    [href]="profileHref()"
                    data-perf-zero-action
                    i18n="@@performance.zero.action"
                    >Review your company profile</a
                  >
                }
              } @else {
                <p
                  class="m-0 mt-3 text-t-13 text-(--text-secondary)"
                  data-perf-zero-action
                  i18n="@@performance.zero.vendorAction"
                >
                  Vendor action: Review your company profile
                </p>
              }
            </section>
          }

          <aec-perf-attention
            [level]="headingLevel() + 1"
            [idPrefix]="idPrefix"
            [report]="report()"
            [loading]="loading()"
            [seam]="seam()"
            [zero]="zero()"
          />

          @if (!zero()) {
            <aec-perf-activity
              [level]="headingLevel() + 1"
              [idPrefix]="idPrefix"
              [report]="report()"
              [loading]="loading()"
              [seam]="seam()"
            />
          }

          @if (loading()) {
            <section aria-hidden="true" class="grid gap-4">
              @for (n of skeletonTables; track n) {
                <div [class]="card" class="grid gap-3">
                  <span
                    class="block h-5 w-1/4 rounded-mark bg-(--surface-sunken) motion-safe:animate-pulse"
                  ></span>
                  @for (r of skeletonRows; track r) {
                    <span
                      class="block h-4 w-full rounded-mark bg-(--surface-sunken) motion-safe:animate-pulse"
                    ></span>
                  }
                </div>
              }
            </section>
          } @else if (report(); as r) {
            @if (!zero()) {
              <aec-perf-products-table
                [level]="headingLevel() + 1"
                [idPrefix]="idPrefix"
                [page]="r.products"
                [query]="currentQuery()"
                [clicksCollected]="clicksCollected()"
                [seam]="seam()"
                [selectedId]="r.scope.product?.id ?? null"
                [mode]="mode()"
                (productPick)="pickProduct($event)"
                (unlistedShown)="setUnlisted('products', $event)"
              />
            }
            <aec-perf-pairs-table
              [level]="headingLevel() + 1"
              [idPrefix]="idPrefix"
              [page]="r.pairs"
              [query]="currentQuery()"
              [clicksCollected]="clicksCollected()"
              [seam]="seam()"
              [mode]="mode()"
              (unlistedShown)="setUnlisted('pairs', $event)"
            />
          }

          <aec-perf-discovery
            [level]="headingLevel() + 1"
            [idPrefix]="idPrefix"
            [mode]="mode()"
            [report]="report()"
            [loading]="loading()"
            [keptCrawls]="keptCrawls()"
            [query]="currentQuery()"
            (retry)="reload(true)"
            (unlistedShown)="setUnlisted('search_pages', $event)"
          />

          <aec-perf-definitions
            [level]="headingLevel() + 1"
            [idPrefix]="idPrefix"
            [exportHref]="exportHref()"
            [classifierVersion]="report()?.measurement?.classifier_version ?? null"
            [mode]="mode()"
          />
        }
      }
    </div>
  `,
})
export class PerformancePage {
  private readonly source = inject(PERFORMANCE_SOURCE);
  private readonly todayFn = inject(PERFORMANCE_TODAY);
  private readonly locale = inject(LOCALE_ID);
  protected readonly live = inject(PerformanceLive);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** `operator` on the admin tab; `vendor` on the vendor route (at the handoff). */
  readonly mode = input.required<PerformanceMode>();
  /** The page title's level: 2 in the vendor portal, 3 in the admin tab. */
  readonly headingLevel = input(2);
  /** The vendor's name, for the operator note. */
  readonly subjectName = input('');
  /** The page's filters. Two-way, so a host can mirror them into its URL. */
  readonly query = model<PerformanceQuery>({});
  /** Vendor mode: the profile editor, for the valid-zero action. */
  readonly profileHref = input<string | null>(null);
  /** Vendor mode: the portal overview, for the no-entitlement state. */
  readonly overviewHref = input<string | null>(null);
  /** Vendor mode: the plans page, for the no-entitlement state (never for a connector-only vendor). */
  readonly plansHref = input<string | null>(null);

  /** Whether the page renders its own polite live region. A host that already owns the
   *  one live region on its screen (the admin vendor page) turns it off and listens to
   *  `announce` instead. */
  readonly liveRegion = input(true);
  /** Every announcement, for a host that owns the live region. */
  readonly announce = output<string>();

  protected readonly idPrefix = `perf-${nextPageId++}`;
  protected readonly card = PERF_CARD;
  /** The operator's words for hidden cells, one PENDING RULING 2026-12-15 block. */
  protected readonly floor = performanceFloorWording();
  protected readonly skeletonTables = [0, 1];
  protected readonly skeletonRows = [0, 1, 2, 3];

  /** The filters, cleaned, and equal by value, so a host echoing the same filters back
   *  through its URL does not reload the report. */
  protected readonly currentQuery = computed(() => cleanQuery(this.query()), { equal: sameQuery });
  protected readonly today = computed(() => this.todayFn());
  protected readonly report = signal<VendorPerformanceResponse | null>(null);
  protected readonly phase = signal<Phase>('loading');
  protected readonly noentConnector = signal(false);
  /** The failed read was refused for the session (401 or 403), not a server failure. */
  protected readonly failedSession = signal(false);
  protected readonly keptCrawls = signal<{ groups: readonly CrawlGroup[]; at: string } | null>(
    null,
  );
  protected readonly loading = computed(() => this.phase() === 'loading');

  private readonly hydrated = signal(false);
  private generation = 0;
  /** The query the shown report answers, so a quiet retry can keep its crawl figures. */
  private reportQuery: PerformanceQuery | null = null;

  protected readonly seam = computed(
    () => this.report()?.notes.some((n) => n.code === 'classification_version_seam') ?? false,
  );
  protected readonly zero = computed(() => {
    const r = this.report();
    return !this.loading() && !!r && isZeroActivity(r.totals);
  });
  protected readonly clicksCollected = computed(
    () => this.report()?.measurement.outbound_clicks === 'available',
  );
  /**
   * Which tables list the rows not on the public site (ruled 2026-12-16, P and Q). Off
   * again on every new report. The CSV asks for them while either table lists them, so
   * the file matches what the page shows.
   */
  private readonly unlistedShown = signal({ products: false, pairs: false, search_pages: false });
  protected readonly exportHref = computed(() => {
    const shown = this.unlistedShown();
    return this.source.exportHref({
      ...this.currentQuery(),
      ...(shown.products || shown.pairs || shown.search_pages
        ? { unlisted: 'include' as const }
        : {}),
    });
  });

  protected setUnlisted(table: PerformanceTableKind, on: boolean): void {
    this.unlistedShown.update((s) => ({ ...s, [table]: on }));
  }

  protected readonly firstUseDay = computed(() => {
    const r = this.report();
    if (!r || !isFirstUse(r)) return null;
    return {
      started: formatDay(r.measurement.started_at, this.locale, true),
      ready: formatDay(firstFullReportDay(r.measurement.started_at), this.locale, true),
    };
  });

  protected readonly zeroText = computed(() => {
    const r = this.report();
    if (!r) return '';
    const from = formatDay(r.window.from, this.locale);
    const to = formatDay(r.window.to, this.locale, true);
    return $localize`:@@performance.zero.body:We measured every day from ${from}:FROM: to ${to}:TO: and found no views of your pages by people, and no outbound clicks. That is normal for a new listing. Crawlers did request your pages, and they are counted below.`;
  });

  constructor() {
    afterNextRender(() => this.hydrated.set(true));
    effect(() => {
      const q = this.currentQuery();
      if (!this.hydrated()) return;
      untracked(() => void this.load(q, false));
    });
    effect(() => {
      const message = this.live.message();
      if (message && !untracked(this.liveRegion)) this.announce.emit(message);
    });
  }

  /** Reload the current filters. `quiet` keeps the page on screen (a section's retry). */
  protected reload(quiet = false): void {
    void this.load(this.currentQuery(), quiet);
  }

  protected setQuery(next: PerformanceQuery): void {
    const q = cleanQuery(next);
    if (sameQuery(q, this.currentQuery())) return;
    this.query.set(q);
  }

  protected pickProduct(id: string | null): void {
    const { from, to } = this.currentQuery();
    this.setQuery({ ...(from && to ? { from, to } : {}), ...(id ? { product: id } : {}) });
  }

  protected jumpToDefinitions(event: Event): void {
    event.preventDefault();
    // A bare `#id` href resolves against `<base href="/">` and would leave the page, so
    // the link moves focus itself.
    const el = this.host.nativeElement.querySelector<HTMLElement>(`#${this.idPrefix}-defs`);
    const heading = el?.querySelector<HTMLElement>('h2, h3, h4, h5, h6');
    el?.scrollIntoView({ block: 'start' });
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
  }

  private async load(q: PerformanceQuery, quiet: boolean): Promise<void> {
    const mine = ++this.generation;
    const previous = this.report();
    const previousQuery = this.reportQuery;
    if (!quiet) this.phase.set('loading');
    try {
      const r = await this.source.summary(q);
      if (mine !== this.generation) return;
      // §5.3 "Partial failure": a crawl section that failed keeps the figures it had for the
      // same filters, with their time.
      const failedNow = !('groups' in r.crawls);
      if (
        failedNow &&
        previous &&
        previousQuery &&
        sameQuery(previousQuery, q) &&
        'groups' in previous.crawls
      ) {
        this.keptCrawls.set({
          groups: previous.crawls.groups,
          at: previous.measurement.last_refreshed_at,
        });
      } else if (!failedNow || !previousQuery || !sameQuery(previousQuery, q)) {
        this.keptCrawls.set(null);
      }
      this.report.set(r);
      this.unlistedShown.set({ products: false, pairs: false, search_pages: false });
      this.reportQuery = q;
      this.phase.set('ready');
      this.live.announce(
        quiet
          ? $localize`:@@performance.live.reloaded:The report was loaded again.`
          : $localize`:@@performance.live.loaded:The report is up to date for the period and product you picked.`,
      );
    } catch (e) {
      if (mine !== this.generation) return;
      if (e instanceof PerformanceNoEntitlementError && this.mode() === 'vendor') {
        this.noentConnector.set(e.connectorOnly);
        this.phase.set('noent');
        return;
      }
      this.failedSession.set(e instanceof PerformanceSessionError);
      this.phase.set('failed');
    }
  }
}
