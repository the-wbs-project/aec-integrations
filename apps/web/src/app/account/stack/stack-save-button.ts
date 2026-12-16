import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  viewChild,
} from '@angular/core';

import { signInHref } from '../../auth/return-path';
import { SignInDialogTrigger } from '../../auth/sign-in-dialog/sign-in-dialog-trigger';
import { AecButton } from '../../shared/button/button';
import { AecIcon } from '../../shared/icon/icon';
import { StackSaveState } from './stack-save-state';

/**
 * `aec-stack-save-button`: "Add to my stack" in the product hero's actions (AECI-2218,
 * rebuilt by AECI-2508 to mock-ups 1a, 1c and 1d, `docs/MY_STACK_SPEC.md` §6).
 *
 * ── CACHE NEUTRAL ──────────────────────────────────────────────────────────
 * The product page is edge-cached and keyed by URL only, so its server HTML must be the
 * same for every visitor. This follows `ReviewCta`: the server and the first browser
 * render draw one neutral control, "Add to my stack" as a link to the sign-in page with
 * a return path to this product. It works with no script, and it reads nothing about the
 * visitor. After hydration (`afterNextRender`, browser only) `StackSaveState` finds out
 * who is reading:
 *
 *  - signed out: the same link. A press opens the sign-in dialog (AECI-2477) and records
 *    the save intent (`stack-save-intent.ts`), so the product is saved on the way back.
 *    Cancelling the dialog before any sign-in method starts clears the intent;
 *  - signed in with a list: the toggle. "Add to my stack", or "In my stack" with a check
 *    (`aria-pressed`). Pressing "In my stack" removes the product from every group;
 *  - signed in, list off or failed: nothing.
 *
 * The hero renders this only while the tier's switch is on (`MY_STACK_ON`), so a tier
 * with My stack off has no trace of it.
 *
 * The status line, Undo and "Add to a group" are `aec-stack-save-status`, under the
 * actions row. Both read the hero's one `StackSaveState`.
 *
 * The host is one item of the hero's actions row, and its control grows to fill it, as
 * `aec-review-cta` does. With nothing to show (`hidden`) the host is empty and hides
 * itself, so it takes no slot in the row.
 */
@Component({
  selector: 'aec-stack-save-button',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecButton, AecIcon, SignInDialogTrigger],
  // `data-md-skip`: a visitor action, not page content (AECI-1433).
  host: { class: 'inline-flex empty:hidden', 'data-md-skip': '' },
  template: `
    @if (state.view() === 'reader') {
      <button
        #toggle
        aecButton
        type="button"
        class="grow aria-pressed:bg-(--surface-on-brand-wash-hover)"
        [variant]="variant()"
        [attr.aria-pressed]="state.inStack() ? 'true' : 'false'"
        [attr.aria-busy]="state.busy() ? 'true' : null"
        (click)="state.toggle()"
        data-testid="stack-save-button"
      >
        @if (state.inStack()) {
          <aec-icon name="check" decorative [size]="4" />
          <span i18n="@@myStack.save.inMyStack">In my stack</span>
        } @else {
          <span i18n="@@myStack.save.add">Add to my stack</span>
        }
      </button>
    } @else if (state.view() !== 'hidden') {
      <!-- Neutral and signed out: a link to sign in, so it works before hydration
             and with no script. nofollow: crawlers have no reason to follow it.
             After hydration a press opens the sign-in dialog (AECI-2477) and records
             the save intent. Cancelling the dialog clears it again. -->
      <a
        aecButton
        class="grow"
        [variant]="variant()"
        [attr.href]="signInHref()"
        aecSignInDialogTrigger="stack"
        [signInProduct]="productName()"
        rel="nofollow"
        (click)="state.recordIntent(productId())"
        (signInDismissed)="state.clearIntent()"
        data-testid="stack-save-sign-in"
      >
        <span i18n="@@myStack.save.add">Add to my stack</span>
      </a>
    }
  `,
})
export class StackSaveButton {
  protected readonly state = inject(StackSaveState);

  /** The product to save. Read only in the browser, after hydration. */
  readonly productId = input.required<string>();
  /** The product's slug, for the sign-in return path. */
  readonly slug = input.required<string>();
  /** The product's name, for the dialog's "You'll come back to <product>." */
  readonly productName = input<string | null>(null);
  /** `on-brand-secondary` in the Forest hero, `secondary` on a white surface. */
  readonly variant = input<'secondary' | 'on-brand-secondary'>('on-brand-secondary');

  /** Back to this product after sign-in. The plain path: nothing else rides in it. */
  protected readonly signInHref = computed(() => signInHref(`/products/${this.slug()}`));

  private readonly toggleRef = viewChild<ElementRef<HTMLElement>>('toggle');

  constructor() {
    effect(() => this.state.registerToggle(this.toggleRef()?.nativeElement ?? null));
    afterNextRender(() => void this.state.reconcile(this.productId()));
  }
}
