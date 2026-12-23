import {
  Component,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  forwardRef,
  inject,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';

import type { PerformanceMode } from '../../performance/performance-discovery';
import {
  FixturePerformanceSource,
  PERFORMANCE_FIXTURE_STATES,
  type PerformanceFixtureState,
  performanceFixture,
} from '../../performance/performance-fixtures';
import { PerformancePage } from '../../performance/performance-page';
import {
  PERFORMANCE_SOURCE,
  PERFORMANCE_TODAY,
  type PerformanceExportQuery,
  type PerformanceQuery,
  type PerformanceSource,
  type PerformanceTableKind,
  type PerformanceTableQuery,
} from '../../performance/performance-source';

const SUBJECT = 'Summit BIM';

/**
 * AECI-941. `/preview/performance?mode=operator|vendor&state=<state>`: the shared
 * Performance page over fixtures, so every §5.3 state can be reviewed, screenshotted,
 * axe-scanned and `impeccable detect`-ed in either mode without a session.
 *
 * Dev-only, like every `/preview` route: blocked on the public tiers by the SSR Worker
 * (`isPreviewPath`). The fixtures live in `performance/performance-fixtures.ts` and are
 * the same ones the admin Insights tab shows until its endpoint merges. `state=drill`
 * opens the first integration's click split and switches the chart to its table.
 * `state=unlisted-on` presses all three "Show N not on the public site" toggles.
 */
@Component({
  selector: 'aec-performance-preview',
  imports: [PerformancePage, RouterLink],
  providers: [
    { provide: PERFORMANCE_SOURCE, useExisting: forwardRef(() => PerformancePreview) },
    {
      provide: PERFORMANCE_TODAY,
      useFactory: () => {
        const preview = inject(PerformancePreview);
        return () => preview.fixture().today;
      },
    },
  ],
  template: `
    <div class="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
      <h1 class="sr-only" i18n="@@preview.performance.heading">Performance page preview</h1>
      <nav
        class="mb-8 grid gap-3 rounded-control border border-dashed border-(--border-strong) bg-(--surface-sunken) p-4 text-t-13"
        i18n-aria-label="@@preview.performance.states"
        aria-label="Preview states"
        data-perf-noprint
      >
        <p class="m-0 font-semibold text-(--text-primary)" i18n="@@preview.performance.caption">
          Preview: Performance page, sample data ({{ fixture().label }})
        </p>
        <div class="flex flex-wrap gap-x-4 gap-y-1">
          <span class="text-(--text-secondary)" i18n="@@preview.performance.mode">Mode</span>
          @for (m of modes; track m) {
            <a
              [routerLink]="[]"
              [queryParams]="{ mode: m, state: state() }"
              [attr.aria-current]="m === mode() ? 'page' : null"
              class="rounded-mark text-(--accent-primary) underline underline-offset-3 aria-[current=page]:font-semibold aria-[current=page]:text-(--text-primary) aria-[current=page]:no-underline"
              >{{ m }}</a
            >
          }
        </div>
        <div class="flex flex-wrap gap-x-4 gap-y-1">
          <span class="text-(--text-secondary)" i18n="@@preview.performance.state">State</span>
          @for (s of states; track s) {
            <a
              [routerLink]="[]"
              [queryParams]="{ mode: mode(), state: s }"
              [attr.aria-current]="s === state() ? 'page' : null"
              class="rounded-mark text-(--accent-primary) underline underline-offset-3 aria-[current=page]:font-semibold aria-[current=page]:text-(--text-primary) aria-[current=page]:no-underline"
              >{{ s }}</a
            >
          }
        </div>
      </nav>

      @for (key of [mode() + ':' + state()]; track key) {
        <aec-performance-page
          [mode]="mode()"
          [headingLevel]="2"
          [subjectName]="subject"
          [query]="fixture().initialQuery"
          profileHref="/preview/vendor-dashboard"
          overviewHref="/preview/vendor-dashboard"
          plansHref="/docs/vendors/plans"
        />
      }
    </div>
  `,
})
export class PerformancePreview implements PerformanceSource {
  private readonly route = inject(ActivatedRoute);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly modes: readonly PerformanceMode[] = ['vendor', 'operator'];
  protected readonly states = PERFORMANCE_FIXTURE_STATES;
  protected readonly subject = SUBJECT;

  private readonly params = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });

  readonly mode = computed<PerformanceMode>(() =>
    this.params().get('mode') === 'operator' ? 'operator' : 'vendor',
  );
  readonly state = computed<PerformanceFixtureState>(() => {
    const raw = this.params().get('state') ?? '';
    return (PERFORMANCE_FIXTURE_STATES as readonly string[]).includes(raw)
      ? (raw as PerformanceFixtureState)
      : 'default';
  });
  readonly fixture = computed(() => performanceFixture(this.state()));
  private readonly source = computed(
    () => new FixturePerformanceSource(this.fixture(), this.mode(), 150),
  );

  private hydrated = false;

  constructor() {
    afterNextRender(() => {
      this.hydrated = true;
      this.drill();
      this.showUnlisted();
    });
    effect(() => {
      this.fixture();
      if (untracked(() => this.hydrated)) {
        this.drill();
        this.showUnlisted();
      }
    });
  }

  /** `state=drill`: once the report lands, open the first click split and show the chart table. */
  private drill(): void {
    if (!this.fixture().drill) return;
    const root = this.host.nativeElement;
    let tries = 0;
    const tick = () => {
      const toggle = root.querySelector<HTMLButtonElement>('[data-pair-toggle]');
      const asTable = root.querySelector<HTMLButtonElement>('[data-perf-as-table]');
      if (toggle && asTable) {
        if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
        if (asTable.getAttribute('aria-pressed') !== 'true') asTable.click();
        return;
      }
      if (++tries < 40) setTimeout(tick, 100);
    };
    setTimeout(tick, 100);
  }

  /** `state=unlisted-on`: once the report lands, press every "Show N not on the public site". */
  private showUnlisted(): void {
    if (!this.fixture().showUnlisted) return;
    const root = this.host.nativeElement;
    let tries = 0;
    const tick = () => {
      const toggles = root.querySelectorAll<HTMLButtonElement>(
        '[data-perf-unlisted-toggle] button',
      );
      if (toggles.length === 3) {
        toggles.forEach((b) => b.click());
        return;
      }
      if (++tries < 40) setTimeout(tick, 100);
    };
    setTimeout(tick, 100);
  }

  summary(q: PerformanceQuery) {
    return this.source().summary(q);
  }

  table<K extends PerformanceTableKind>(kind: K, q: PerformanceTableQuery<K>) {
    return this.source().table(kind, q);
  }

  exportHref(q: PerformanceExportQuery): string {
    return this.source().exportHref(q);
  }
}
