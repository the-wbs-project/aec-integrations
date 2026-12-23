import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import type { StackSurface } from '../../analytics/analytics';
import { AecButton } from '../../shared/button/button';
import { MyStackStore } from './my-stack-store';
import { StackTotalsControl } from './stack-totals-control';

/**
 * The Privacy Policy heading the notice links to. The "Saved software list" entry is a
 * bullet under "What we collect", and the legal page gives ids to headings only
 * (`docs-markdown.ts`), so the link lands on that heading.
 */
export const STACK_PRIVACY_FRAGMENT = 'what-we-collect';

/**
 * `aec-stack-notice`: the first-save notice for My stack (AECI-2218, rebuilt to option B
 * by AECI-2508, `docs/MY_STACK_SPEC.md` §6, rulings 37, 57 and 11, mock-ups 1e and 2).
 *
 * The privacy notice for the list. It is not consent: no tick box, and the save has
 * already gone through when it shows. Once it is on screen it calls `notice-seen`, which
 * stamps `profiles.stack_notice_seen_at`.
 *
 * It names, in plain words, the five things §6 lists:
 *
 *  1. only the reader sees the list: "Only you see your stack.";
 *  2. we use it for them: "We use it to show what works with your software.";
 *  3. the vendor total: "Vendors on a paid plan may see a monthly range of how many
 *     accounts list each of their products, never for fewer than 5 accounts and never
 *     who." A "may", as the Privacy Policy words it (ruling 94);
 *  4. the control that leaves the list out of those totals: `aec-stack-totals-control`,
 *     held in the notice itself, "Leave me out" or "Count me in". On the stack page the
 *     Privacy card holds it, so the notice says where instead ({@link holdsControl});
 *  5. the Privacy Policy: "Privacy details", to the section that holds the list.
 *
 * It stays open until "Got it": across pages and reloads, on every surface that holds
 * it (`MyStackStore.noticeOpen`). "Got it" records nothing on the server.
 *
 * Two tones: `on-brand` under the product hero's save row, on the Forest ground, and
 * `default` under the stack page's list, on white.
 *
 * Renders nothing until the store opens it, so it adds nothing to a server render.
 */
@Component({
  selector: 'aec-stack-notice',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecButton, RouterLink, StackTotalsControl],
  host: { class: 'ph-no-capture block' },
  template: `
    @if (visible()) {
      <div [class]="panelClass()" data-testid="stack-notice">
        <p i18n="@@myStack.notice.private">
          Only you see your stack. We use it to show what works with your software.
        </p>
        <p class="mt-2" data-testid="stack-notice-total" i18n="@@myStack.notice.total">
          Vendors on a paid plan may see a monthly range of how many accounts list each of their
          products, never for fewer than 5 accounts and never who.
        </p>
        @if (holdsControl()) {
          <div class="mt-3 border-t pt-3" [class]="ruleClass()">
            <aec-stack-totals-control [tone]="tone()" [showHelp]="false" />
          </div>
        } @else {
          <!-- The stack page holds the control in its Privacy card, so the notice
               points to it rather than showing it twice (AECI-2476). The card sits
               beside the list on a wide screen and below it on a phone, so the
               sentence names no direction. -->
          <p
            class="mt-2"
            data-testid="stack-notice-control-pointer"
            i18n="@@myStack.notice.controlPointer"
          >
            You can leave the totals under Privacy on this page.
          </p>
        }
        <div class="mt-3 flex flex-wrap items-center justify-between gap-x-5 gap-y-1">
          <a
            [class]="linkClass()"
            routerLink="/legal/privacy"
            [fragment]="privacyFragment"
            data-testid="stack-notice-policy"
            i18n="@@myStack.notice.privacyDetails"
            >Privacy details</a
          >
          <button
            aecButton
            type="button"
            [compact]="true"
            [variant]="onBrand() ? 'on-brand-secondary' : 'secondary'"
            (click)="dismiss()"
            data-testid="stack-notice-dismiss"
            i18n="@@myStack.notice.gotIt"
          >
            Got it
          </button>
        </div>
      </div>
    }
  `,
})
export class StackNotice {
  private readonly store = inject(MyStackStore);
  private readonly injector = inject(Injector);

  /** The surface this copy of the notice sits on. */
  readonly surface = input.required<StackSurface>();
  /** `on-brand` on the product hero's Forest ground, `default` on a white page. */
  readonly tone = input<'default' | 'on-brand'>('default');
  /**
   * Whether the notice holds the totals control itself (item 4). True on the product
   * page. The stack page passes `false`: its Privacy card holds the control, so the
   * notice names where it is in one sentence instead of showing it twice.
   */
  readonly holdsControl = input(true);

  /**
   * "Got it" was pressed. The host may move focus to the control that opened the
   * notice. With no handler, focus goes to the page's `<main>` so it never drops.
   */
  readonly dismissed = output<void>();

  protected readonly privacyFragment = STACK_PRIVACY_FRAGMENT;

  protected readonly visible = computed(() => this.store.noticeOpen());
  protected readonly onBrand = computed(() => this.tone() === 'on-brand');

  protected readonly panelClass = computed(() =>
    this.onBrand()
      ? 'mt-2 max-w-prose rounded-panel border border-(--border-on-brand-subtle) bg-(--surface-hero-panel) p-4 text-t-14 leading-relaxed text-(--text-on-brand)'
      : 'max-w-prose rounded-panel border border-(--border-default) bg-(--surface-sunken) p-4 text-t-14 leading-relaxed text-(--text-primary)',
  );

  protected readonly ruleClass = computed(() =>
    this.onBrand() ? 'border-(--border-on-brand-subtle)' : 'border-(--border-default)',
  );

  protected readonly linkClass = computed(() =>
    this.onBrand()
      ? 'inline-flex min-h-11 items-center rounded-mark font-semibold text-(--text-on-brand) underline underline-offset-3 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--focus-ring-on-brand)'
      : 'inline-flex min-h-11 items-center rounded-mark text-(--accent-primary) underline underline-offset-3 hover:text-(--accent-primary-hover) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)',
  );

  constructor() {
    // Browser only. Stamp `notice_seen_at` after the render that put the notice on
    // screen, not before: §6 records that it was shown. A notice that never renders is
    // never stamped. The store calls the API once per session.
    afterRenderEffect(() => {
      if (this.visible()) void this.store.markNoticeSeen();
    });
  }

  protected dismiss(): void {
    this.store.dismissNotice();
    this.dismissed.emit();
    // The button goes with the notice. When no host took focus, keep it on the page.
    afterNextRender(
      () => {
        const active = document.activeElement;
        if (active === null || active === document.body) {
          document.getElementById('main')?.focus({ preventScroll: true });
        }
      },
      { injector: this.injector },
    );
  }
}
