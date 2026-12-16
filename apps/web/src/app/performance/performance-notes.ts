import { Component, LOCALE_ID, computed, inject, input } from '@angular/core';

import type { VendorNote } from '@aeci/shared/api/vendor-performance';
import { SMALL_GROUP_FLOOR } from '@aeci/shared/api/vendor-performance-rules';

import { Chip } from '../shared/chip/chip';
import { performanceFloorWording } from './performance-floor-wording';
import { formatDay, formatInstant } from './performance-format';

type Params = Readonly<Record<string, string | number>>;

function str(params: Params, key: string): string {
  const v = params[key];
  return v === undefined ? '' : String(v);
}

function num(params: Params, key: string): number {
  const v = Number(params[key]);
  return Number.isFinite(v) ? v : 0;
}

/**
 * The note codes the top list leaves to their own section: the search block explains a
 * console that is not connected or out of date, and a failed section says so where it
 * sits. Listing them twice would be noise.
 */
const SHOWN_IN_SECTION = new Set<VendorNote['code']>([
  'search_console_not_connected',
  'search_console_stale',
]);

/** Prose for one note, in the reader's words (§4.4). `message` is the untranslated fallback. */
export function performanceNoteText(
  note: VendorNote,
  locale: string,
  mode: 'operator' | 'vendor' = 'vendor',
): string {
  const p = note.params ?? {};
  switch (note.code) {
    case 'classification_is_heuristic':
      return $localize`:@@performance.note.heuristicViews:Views leave out requests we judged to be automated. That judgement is a heuristic, so a few automated requests may remain and a few people may be left out.`;
    case 'days_unclassified': {
      // A share of the days with views in both periods (the reader counts both), never
      // of the calendar days.
      const days = num(p, 'days');
      const withViews = num(p, 'days_with_views');
      return days === 1
        ? $localize`:@@performance.note.unclassifiedOf.one:1 of the ${withViews}:WITH_VIEWS: days with views in this period and the one before has not been checked for automated requests yet, so its views are not filtered.`
        : $localize`:@@performance.note.unclassifiedOf.many:${days}:DAYS: of the ${withViews}:WITH_VIEWS: days with views in this period and the one before have not been checked for automated requests yet, so their views are not filtered.`;
    }
    case 'classification_version_seam': {
      const on = str(p, 'changed_on');
      const date = on ? formatDay(on, locale, true) : '';
      return $localize`:@@performance.note.seam:How we filter automation changed on ${date}:DATE:. Counts on either side of that date are not compared.`;
    }
    case 'series_spans_degraded_days': {
      // The reader counts both periods, and keeps those days in the totals: they are
      // gaps in the chart only (`vendor-performance.ts`, `totalsOf`).
      const days = num(p, 'degraded_days');
      const requested = num(p, 'requested');
      return days === 1
        ? $localize`:@@performance.note.degradedOf.one:1 of the ${requested}:REQUESTED: days in this period and the one before was measured with part of our recording down. It is a gap in the chart, but its views are still in the totals, which may be too high.`
        : $localize`:@@performance.note.degradedOf.many:${days}:DAYS: of the ${requested}:REQUESTED: days in this period and the one before were measured with part of our recording down. They are gaps in the chart, but their views are still in the totals, which may be too high.`;
    }
    case 'pair_attribution_starts_at': {
      const since = str(p, 'since');
      const date = since ? formatDay(since, locale, true) : '';
      return $localize`:@@performance.note.pairSince:Integration page views are counted for your products from ${date}:DATE:. Before that date they are missing, not zero.`;
    }
    case 'small_group_suppressed':
      // The wording differs by mode, like the reader's own message: a vendor is told why
      // cells are hidden, the operator which cells a vendor does not see.
      return mode === 'operator'
        ? performanceFloorWording().operatorNote
        : $localize`:@@performance.note.floor:Some source and country cells are hidden for privacy. Some count fewer than ${SMALL_GROUP_FLOOR}:FLOOR:, and others are hidden beside them so the hidden cells together count ${SMALL_GROUP_FLOOR}:FLOOR: or more.`;
    case 'window_partly_measured': {
      const from = str(p, 'measured_from');
      const date = from ? formatDay(from, locale, true) : '';
      const measured = num(p, 'measured_days');
      const days = num(p, 'days');
      return $localize`:@@performance.note.partlyMeasured:Our records start on ${date}:DATE:, so these totals cover ${measured}:MEASURED: of the ${days}:DAYS: days in this period. Days before that are missing, not zero.`;
    }
    case 'in_app_navigation_counted_from': {
      // AECI-940, ruled 2026-12-16. Both modes: the vendor reads the same seam.
      const since = str(p, 'since');
      const date = since ? formatDay(since, locale, true) : '';
      return $localize`:@@performance.note.inAppSince:Product and profile views count visits that moved to the page from inside the site from ${date}:DATE:. Before that date they count only visits that opened the page directly, so earlier figures are lower. Integration page views always counted both.`;
    }
    case 'outbound_clicks_partial': {
      const since = str(p, 'since');
      const date = since ? formatDay(since, locale, true) : '';
      const collected = num(p, 'days_collected');
      const days = num(p, 'days');
      return $localize`:@@performance.note.clicksPartial:Outbound clicks are collected from ${date}:DATE:, so the click figures cover ${collected}:COLLECTED: of the ${days}:DAYS: days in this period. Days without them are missing, not zero.`;
    }
    case 'outbound_clicks_truncated': {
      const days = num(p, 'days');
      return $localize`:@@performance.note.clicksTruncated:On ${days}:DAYS: days of this period we kept only the largest click groups, so click figures on those days are a floor.`;
    }
    case 'referrer_source_is_unverified':
      return $localize`:@@performance.note.referrer:A visitor's browser reports where it came from. We cannot check that report, so a source shown here is the one the browser claimed.`;
    case 'partial_failure':
      return $localize`:@@performance.note.partial:One section did not load. It says so where it sits. The rest of the page is current.`;
    case 'search_console_stale': {
      const at = str(p, 'last_pulled_at');
      const when = at ? formatInstant(at, locale) : '';
      return $localize`:@@performance.note.searchStale:Search engine data is out of date. The last pull was ${when}:WHEN:.`;
    }
    case 'search_console_not_connected':
      return $localize`:@@performance.note.searchOff:Search engine data is not connected yet.`;
    default:
      return note.message;
  }
}

/**
 * The caveats above the figures (AECI-941, the admin notes pattern). The severity is a
 * dense chip with a word, Caveat or Note, so colour is never the only signal. A plain
 * list, not an `aside`: these belong to the numbers below them.
 */
@Component({
  selector: 'aec-perf-notes',
  imports: [Chip],
  host: { class: 'block' },
  template: `
    @let items = rendered();
    @if (items.length > 0) {
      <ul
        role="list"
        class="m-0 grid list-none gap-3 rounded-panel border border-(--border-default) bg-(--surface-base) p-4"
        i18n-aria-label="@@performance.notes.aria"
        aria-label="About these numbers"
        data-perf-notes
      >
        @for (n of items; track n.key) {
          <li class="flex items-start gap-3 text-t-14" [attr.data-note]="n.code">
            <aec-chip density="dense" class="shrink-0" [tone]="n.warn ? 'strong' : 'sunken'">
              @if (n.warn) {
                <ng-container i18n="@@performance.notes.caveat">Caveat</ng-container>
              } @else {
                <ng-container i18n="@@performance.notes.note">Note</ng-container>
              }
            </aec-chip>
            <span class="min-w-0 max-w-measure text-(--text-secondary)">{{ n.text }}</span>
          </li>
        }
      </ul>
    }
  `,
})
export class PerformanceNotes {
  private readonly locale = inject(LOCALE_ID);
  readonly notes = input.required<readonly VendorNote[]>();
  readonly mode = input<'operator' | 'vendor'>('vendor');

  protected readonly rendered = computed(() =>
    this.notes()
      .filter((n) => !SHOWN_IN_SECTION.has(n.code))
      .map((n, i) => ({
        key: `${n.code}-${i}`,
        code: n.code,
        warn: n.severity === 'warn',
        text: performanceNoteText(n, this.locale, this.mode()),
      })),
  );
}
