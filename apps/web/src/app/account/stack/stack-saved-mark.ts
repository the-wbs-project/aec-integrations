import { ChangeDetectionStrategy, Component } from '@angular/core';

import { AecIcon } from '../../shared/icon/icon';

/**
 * `aec-stack-saved-mark`: "In your stack", with a check, on a browse card or table
 * row of a product the reader saved (AECI-2509, `MY_STACK_SPEC.md` §13, mock-up 5a).
 *
 * Text, not a control: it says what is true and does nothing. The product page's
 * toggle is where a reader removes it. The host renders it only after hydration, from
 * the reader's own list, so the cached HTML never holds it.
 */
@Component({
  selector: 'aec-stack-saved-mark',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecIcon],
  host: {
    class:
      'ph-no-capture inline-flex items-center gap-1 text-t-12 font-semibold tracking-[0.01em] whitespace-nowrap text-(--accent-primary)',
    'data-testid': 'stack-saved-mark',
  },
  template: `
    <aec-icon name="check" [size]="3.5" decorative />
    <span i18n="@@myStack.browse.savedMark">In your stack</span>
  `,
})
export class StackSavedMark {}
