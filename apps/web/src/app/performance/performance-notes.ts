import { Component, LOCALE_ID, computed, inject, input } from '@angular/core';

import type { VendorNote } from '@aeci/shared/api/vendor-performance';
import { SMALL_GROUP_FLOOR } from '@aeci/shared/api/vendor-performance-rules';

import { Chip } from '../shared/chip/chip';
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
export function performanceNoteText(note: VendorNote, locale: string): string {
  const p = note.params ?? {};
  switch (note.code) {
    case 'classification_is_heuristic':
      return $localize`:@@performance.note.heuristic:Views leave out visits we judged to be automated. That judgement is a heuristic, so a few automated visits may remain and a few people may be left out.`;
    case 'days_unclassified': {
      const days = num(p, 'days');
      return days === 1
        ? $localize`:@@performance.note.unclassified.one:1 day in this period has not been checked for automated visits yet, so its views are not filtered.`
        : $localize`:@@performance.note.unclassified.many:${days}:DAYS: days in this period have not been checked for automated visits yet, so their views are not filtered.`;
    }
    case 'classification_version_seam': {
      const on = str(p, 'changed_on');
      const date = on ? formatDay(on, locale, true) : '';
      return $localize`:@@performance.note.seam:How we filter automation changed on ${date}:DATE:. Counts on either side of that date are not compared.`;
    }
    case 'series_spans_degraded_days': {
      const days = num(p, 'degraded_days');
      return days === 1
        ? $localize`:@@performance.note.degraded.one:1 day in this period was measured with part of our recording down. It is marked in the chart and left out of the counts.`
        : $localize`:@@performance.note.degraded.many:${days}:DAYS: days in this period were measured with part of our recording down. They are marked in the chart and left out of the counts.`;
    }
    case 'pair_attribution_starts_at': {
      const since = str(p, 'since');
      const date = since ? formatDay(since, locale, true) : '';
      return $localize`:@@performance.note.pairSince:Integration page views are counted for your products from ${date}:DATE:. Before that date they are missing, not zero.`;
    }
    case 'small_group_suppressed':
      return $localize`:@@performance.note.floor:Sources and countries with fewer than ${SMALL_GROUP_FLOOR}:FLOOR: arrivals show as "fewer than ${SMALL_GROUP_FLOOR}:FLOOR:".`;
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

  protected readonly rendered = computed(() =>
    this.notes()
      .filter((n) => !SHOWN_IN_SECTION.has(n.code))
      .map((n, i) => ({
        key: `${n.code}-${i}`,
        code: n.code,
        warn: n.severity === 'warn',
        text: performanceNoteText(n, this.locale),
      })),
  );
}
