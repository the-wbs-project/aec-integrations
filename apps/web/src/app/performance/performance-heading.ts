import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input } from '@angular/core';

/** The four looks a Performance heading takes, whatever its level. */
export type PerformanceHeadingLook = 'title' | 'section' | 'group' | 'block';

const LOOK: Record<PerformanceHeadingLook, string> = {
  title: 'block font-display text-t-24 font-semibold leading-tight text-(--text-primary)',
  section: 'block font-display text-t-20 font-semibold leading-snug text-(--text-primary)',
  group: 'block text-t-16 font-semibold leading-snug text-(--text-primary)',
  block: 'block text-t-14 font-semibold leading-snug text-(--text-primary)',
};

/**
 * A heading whose level depends on the mount and whose look does not (AECI-941).
 *
 * The vendor portal's tab owns `h2`, so the page title is `h2` there. In the admin tab
 * the vendor's name is `h2`, so every heading of the page sits one level lower. The
 * look is the same in both (the wireframe's `data-hl` rule). The size goes on an inner
 * span, because the global `h1` to `h3` rules are unlayered and a size utility on the
 * heading itself never renders (`DESIGN.md` "The Unlayered-Heading Rule").
 */
@Component({
  selector: 'aec-perf-heading',
  imports: [NgTemplateOutlet],
  host: { class: 'block' },
  template: `
    <ng-template #text
      ><span [class]="lookClass()"><ng-content /></span
    ></ng-template>
    @switch (clamped()) {
      @case (2) {
        <h2 [attr.id]="headingId()" class="m-0"><ng-container [ngTemplateOutlet]="text" /></h2>
      }
      @case (3) {
        <h3 [attr.id]="headingId()" class="m-0"><ng-container [ngTemplateOutlet]="text" /></h3>
      }
      @case (4) {
        <h4 [attr.id]="headingId()" class="m-0"><ng-container [ngTemplateOutlet]="text" /></h4>
      }
      @case (5) {
        <h5 [attr.id]="headingId()" class="m-0"><ng-container [ngTemplateOutlet]="text" /></h5>
      }
      @default {
        <h6 [attr.id]="headingId()" class="m-0"><ng-container [ngTemplateOutlet]="text" /></h6>
      }
    }
  `,
})
export class PerformanceHeading {
  readonly level = input.required<number>();
  readonly look = input<PerformanceHeadingLook>('section');
  readonly headingId = input<string | null>(null);

  protected readonly clamped = computed(() => Math.min(6, Math.max(2, this.level())));
  protected readonly lookClass = computed(() => LOOK[this.look()]);
}
