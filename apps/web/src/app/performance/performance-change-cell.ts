import { Component, LOCALE_ID, inject, input } from '@angular/core';

import { AecIcon } from '../shared/icon/icon';
import { type PerformanceChange, formatCount } from './performance-format';

/**
 * A table's "Change in views" cell (AECI-941): "5 more" or "3 fewer" with the previous
 * count under it ("from 37"). Never a percentage (§2.3 rule 8). The arrow is
 * decorative; the words carry the direction.
 */
@Component({
  selector: 'aec-perf-change',
  imports: [AecIcon],
  host: { class: 'block whitespace-nowrap' },
  template: `
    @let c = change();
    @if (c) {
      <span class="inline-flex items-center gap-1 font-semibold text-(--text-primary)">
        @switch (c.kind) {
          @case ('more') {
            <span class="inline-flex rotate-180"
              ><aec-icon name="arrow-down" decorative [size]="3.5" /></span
            >&ngsp;
            <span i18n="@@performance.change.more">{{ fmt(c.diff) }} more</span>
          }
          @case ('fewer') {
            <aec-icon name="arrow-down" decorative [size]="3.5" />
            <span i18n="@@performance.change.fewer">{{ fmt(c.diff) }} fewer</span>
          }
          @case ('same') {
            <span i18n="@@performance.change.same">Same as before</span>
          }
          @default {
            <span class="font-normal text-(--text-secondary)" i18n="@@performance.change.none"
              >No change</span
            >
          }
        }</span
      >&ngsp;
      @if (previous() !== null) {
        <span class="block text-t-13 text-(--text-secondary)" i18n="@@performance.change.from"
          >from {{ fmt(previous()!) }}</span
        >
      }
    } @else {
      <span class="text-(--text-secondary)" i18n="@@performance.change.notCompared"
        >Not compared</span
      >
    }
  `,
})
export class PerformanceChangeCell {
  private readonly locale = inject(LOCALE_ID);
  readonly change = input.required<PerformanceChange | null>();
  readonly previous = input<number | null>(null);

  protected fmt(n: number): string {
    return formatCount(n, this.locale);
  }
}
