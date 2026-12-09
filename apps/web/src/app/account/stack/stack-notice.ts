import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  afterRenderEffect,
  computed,
  inject,
  input,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import type { StackSurface } from '../../analytics/analytics';
import { MyStackStore } from './my-stack-store';

/**
 * The Privacy Policy heading the notice links to. The "Saved software list" entry is a
 * bullet under "What we collect", and the legal page gives ids to headings only
 * (`docs-markdown.ts`), so the link lands on that heading.
 */
export const STACK_PRIVACY_FRAGMENT = 'what-we-collect';

/**
 * `aec-stack-notice`: the first-save notice for My stack (AECI-2218,
 * `docs/MY_STACK_SPEC.md` §6, rulings 37 and 57).
 *
 * The privacy notice for the list. It is not consent: no tick box, no button to
 * accept, and the save has already gone through when it shows. It sits at normal
 * weight beside the save, on the surface that saved (`MyStackStore.noticeSurface`).
 * Once it is on screen it calls `notice-seen`, which stamps
 * `profiles.stack_notice_seen_at`, so it shows once.
 *
 * It names, in plain words, the five things §6 lists: only the reader sees the list;
 * we use it to filter and annotate the directory for them; vendors on a paid plan may
 * see a monthly total per product, as a range, never below 5 and never who; the
 * account page's switch; and the Privacy Policy. The vendor total is a "may", as the
 * Privacy Policy words it (ruling 94).
 *
 * Renders nothing until a save asks for it, so it adds nothing to a server render.
 */
@Component({
  selector: 'aec-stack-notice',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  host: { class: 'block' },
  template: `
    @if (visible()) {
      <div [class]="panelClass()" data-testid="stack-notice">
        <p i18n="@@myStack.notice.private">
          Only you see your stack. We use it to filter and annotate the directory for you.
        </p>
        <p class="mt-2" data-testid="stack-notice-total" i18n="@@myStack.notice.total">
          Vendors on a paid plan may see a monthly total of how many accounts list each of their own
          products. The total is shown only as a range, never when fewer than 5 accounts list the
          product, and never with who they are.
        </p>
        <p class="mt-2" i18n="@@myStack.notice.switch">
          Your
          <a [class]="linkClass()" routerLink="/account" fragment="my-stack">account page</a>
          has a switch that leaves your stack out of those totals.
          <a
            [class]="linkClass()"
            routerLink="/legal/privacy"
            [fragment]="privacyFragment"
            data-testid="stack-notice-policy"
            >Read "Saved software list" in our Privacy Policy</a
          >.
        </p>
      </div>
    }
  `,
})
export class StackNotice {
  private readonly store = inject(MyStackStore);
  private readonly destroyRef = inject(DestroyRef);

  /** The surface this copy of the notice sits on. It shows only for a save made there. */
  readonly surface = input.required<StackSurface>();
  /** `on-brand` on the product hero's Forest ground, `default` on a white page. */
  readonly tone = input<'default' | 'on-brand'>('default');

  protected readonly privacyFragment = STACK_PRIVACY_FRAGMENT;

  protected readonly visible = computed(() => this.store.noticeSurface() === this.surface());

  protected readonly panelClass = computed(() =>
    this.tone() === 'on-brand'
      ? 'mt-4 max-w-prose rounded-panel border border-(--border-on-brand-subtle) bg-(--surface-hero-panel) p-4 text-t-14 leading-relaxed text-(--text-on-brand)'
      : 'max-w-prose rounded-panel border border-(--border-default) bg-(--surface-sunken) p-4 text-t-14 leading-relaxed text-(--text-primary)',
  );

  protected readonly linkClass = computed(() =>
    this.tone() === 'on-brand'
      ? 'text-(--text-on-brand) underline underline-offset-2 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--focus-ring-on-brand)'
      : 'text-(--accent-primary) underline underline-offset-2 hover:text-(--accent-primary-hover) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)',
  );

  constructor() {
    // Browser only. Stamp `notice_seen_at` after the render that put the notice on
    // screen, not before: §6 records that it was shown. A notice that never renders
    // is never stamped. The store calls the API once per session.
    afterRenderEffect(() => {
      if (this.visible()) void this.store.markNoticeSeen();
    });
    // The notice belongs to one visit of one surface. Leaving it hides the notice.
    this.destroyRef.onDestroy(() => this.store.clearNotice(this.surface()));
  }
}
