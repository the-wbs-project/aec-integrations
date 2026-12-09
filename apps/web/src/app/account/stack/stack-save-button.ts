import {
  ChangeDetectionStrategy,
  Component,
  afterNextRender,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AuthService } from '../../auth/auth.service';
import { AecButton } from '../../shared/button/button';
import { MyStackStore, type StackSaveOutcome } from './my-stack-store';

/**
 * `aec-stack-save-button`: "Add to my stack" in the product hero's actions (AECI-2218,
 * `docs/MY_STACK_SPEC.md` §4.5, §6).
 *
 * ── CACHE NEUTRAL ──────────────────────────────────────────────────────────
 * The product page is edge-cached and keyed by URL only, so its server HTML must be
 * the same for every reader. This follows the `ReviewCta` pattern, one step further:
 * it renders **nothing** until `afterNextRender` (browser only) has found a signed-in
 * reader and a list the API will serve. A signed-out reader, a tier with
 * `MY_STACK_ENABLED` off (`404`) and a failed read all leave it empty. The hero also
 * mounts it only after hydration, so the server HTML does not hold its tag.
 *
 * The host is `display: contents`: empty, it takes no column in the hero's action grid.
 *
 * ── STATES ─────────────────────────────────────────────────────────────────
 * "Add to my stack" saves into "no group". Once the product is on the list the button
 * gives way to "In your stack" and a "View my stack" link. The first save shows the
 * notice (`aec-stack-notice`, placed by the hero under the actions). The save's
 * outcome is announced through the polite status line, which is in the DOM from the
 * moment the button is.
 */
@Component({
  selector: 'aec-stack-save-button',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecButton, RouterLink],
  host: { class: 'contents' },
  template: `
    @if (visible()) {
      <div class="flex min-w-0 flex-col gap-1" data-testid="stack-save">
        @if (inStack()) {
          <span
            class="inline-flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 text-sm"
            [class]="onBrand() ? 'text-(--text-on-brand-secondary)' : 'text-(--text-secondary)'"
          >
            <span i18n="@@myStack.save.inStack">In your stack</span>
            <a
              routerLink="/account/stack"
              class="font-semibold underline-offset-2"
              [class]="linkClass()"
              i18n="@@myStack.save.view"
              >View my stack</a
            >
          </span>
        } @else {
          <button
            aecButton
            type="button"
            class="grow"
            [variant]="variant()"
            [disabled]="saving()"
            (click)="save()"
            data-testid="stack-save-button"
          >
            @if (saving()) {
              <span i18n="@@myStack.save.saving">Saving…</span>
            } @else {
              <span i18n="@@myStack.save.add">Add to my stack</span>
            }
          </button>
        }
        <!-- In the DOM before the first save, so the outcome is announced. Out of the
             flow while empty, so it adds no gap under the button. -->
        <p
          class="text-xs font-semibold"
          [class]="onBrand() ? 'text-(--text-on-brand)' : 'text-(--text-primary)'"
          [class.sr-only]="!statusText()"
          role="status"
          aria-live="polite"
          data-testid="stack-save-status"
        >
          {{ statusText() }}
        </p>
      </div>
    }
  `,
})
export class StackSaveButton {
  private readonly auth = inject(AuthService);
  private readonly store = inject(MyStackStore);

  /** The product to save. Read only in the browser, after hydration. */
  readonly productId = input.required<string>();
  /** `on-brand-secondary` in the Forest hero, `secondary` on a white surface. */
  readonly variant = input<'secondary' | 'on-brand-secondary'>('on-brand-secondary');

  protected readonly onBrand = computed(() => this.variant() === 'on-brand-secondary');

  protected readonly linkClass = computed(() =>
    this.onBrand()
      ? 'text-(--text-on-brand) underline hover:text-(--text-on-brand) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--focus-ring-on-brand)'
      : 'text-(--accent-primary) hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)',
  );

  /** True once a signed-in reader's list has loaded. */
  private readonly signedIn = signal(false);
  protected readonly visible = computed(
    () => this.signedIn() && this.store.availability() === 'ready',
  );
  protected readonly inStack = computed(() => this.store.savedProductIds().has(this.productId()));

  protected readonly saving = signal(false);
  private readonly outcome = signal<StackSaveOutcome | null>(null);

  protected readonly statusText = computed(() => {
    switch (this.outcome()) {
      case 'added':
        return $localize`:@@myStack.save.added:Saved to your stack.`;
      case 'limit':
        return $localize`:@@myStack.save.limit:Your stack is full. Remove a product from it first.`;
      case 'error':
        return $localize`:@@myStack.save.failed:Could not save. Try again.`;
      default:
        return '';
    }
  });

  constructor() {
    afterNextRender(() => void this.reconcile());
  }

  private async reconcile(): Promise<void> {
    if (!this.auth.isConfigured()) return;
    try {
      if (!(await this.auth.isSignedIn())) return;
      this.signedIn.set(true);
      await this.store.load();
    } catch {
      // Any failure leaves the button hidden. Nothing on the page depends on it.
    }
  }

  protected async save(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    this.outcome.set(null);
    try {
      this.outcome.set(await this.store.save(this.productId(), 'product_page'));
    } finally {
      this.saving.set(false);
    }
  }
}
