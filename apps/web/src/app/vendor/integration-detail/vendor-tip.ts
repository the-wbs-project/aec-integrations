import { OverlayModule, type ConnectedPosition } from '@angular/cdk/overlay';
import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { Chip } from '../../shared/chip/chip';
import { AecIcon } from '../../shared/icon/icon';

import type { Tone } from './integration-detail-model';
import { STATUS_CHIP_ICON, STATUS_CHIP_TONE } from './integration-detail-styles';

let nextId = 0;

/**
 * A tooltip for the integration detail page (§6.17.9): a real `<button>` trigger and
 * a `cdkConnectedOverlay` panel that portals out of any clipping container. It opens
 * on hover and focus as well as click, so it stays on the CDK overlay and is not the
 * click-only info pop-out (DESIGN.md "Info pop-out", AECI-2022).
 *
 * The page needs three triggers, and the panel holds up to three lines:
 *
 * - `info`: the small "i" beside a label. Its accessible name is "About {label}",
 *   and the explanation is its `aria-describedby`;
 * - `pill`: a status pill that explains itself. Its visible text is its name;
 * - `flag`: an open change request or disagreement on a row. Activating it jumps
 *   to the item (`activate`). The panel holds no link, because a link in a
 *   portaled overlay cannot be reached with Tab.
 *
 * ── WCAG 1.4.13 ─────────────────────────────────────────────────────────────
 * The panel opens on hover, focus and click. It stays open while the pointer is
 * over it, with a short grace period across the gap (hoverable). Escape closes it
 * from anywhere, without moving focus or the pointer (dismissible). It stays until
 * the pointer leaves, focus leaves or Escape (persistent). An Escape that closes an
 * open panel is marked handled (`preventDefault`, in the capture phase, so before any
 * form sees it): a portal nested form (`aecCloseOnEscape`, `vendor/shared/close-on-escape.ts`)
 * then stays open, and the next Escape closes the form (AECI-2133). The full text is also
 * the trigger's `aria-describedby` target, always in the DOM and visually hidden,
 * so assistive tech never depends on the overlay. The panel itself is
 * `aria-hidden`, so its text is not read twice.
 *
 * Every trigger is at least 24 by 24 CSS pixels (WCAG 2.5.8).
 */
@Component({
  selector: 'aec-vendor-tip',
  imports: [OverlayModule, Chip, AecIcon],
  styles: [':host { display: inline-flex; max-width: 100%; vertical-align: middle; }'],
  template: `
    <button
      #origin="cdkOverlayOrigin"
      #trigger
      cdkOverlayOrigin
      type="button"
      [class]="triggerClass()"
      [attr.data-tone]="variant() === 'pill' ? tone() : null"
      [attr.aria-label]="variant() === 'pill' ? null : label()"
      [attr.aria-describedby]="descId"
      [attr.aria-expanded]="variant() === 'flag' ? null : open()"
      [attr.data-testid]="testId()"
      (click)="onClick()"
      (mouseenter)="show()"
      (mouseleave)="scheduleClose()"
      (focus)="show()"
      (blur)="close()"
    >
      @switch (variant()) {
        @case ('pill') {
          <aec-chip density="dense" [tone]="chipTone()" [icon]="chipIcon()">{{ label() }}</aec-chip>
        }
        @case ('flag') {
          <aec-icon name="flag" decorative [size]="4" />
        }
        @default {
          <aec-icon name="info" decorative [size]="4" />
        }
      }
    </button>
    <span [id]="descId" class="sr-only">{{ description() }}</span>

    <ng-template
      cdkConnectedOverlay
      [cdkConnectedOverlayOrigin]="origin"
      [cdkConnectedOverlayOpen]="open() && lines().length > 0"
      [cdkConnectedOverlayPositions]="positions"
      (detach)="open.set(false)"
    >
      <div
        aria-hidden="true"
        data-testid="vendor-tip-panel"
        class="max-w-xs space-y-2 rounded-panel border border-(--border-default) bg-(--surface-raised) px-3 py-3 text-sm leading-relaxed text-(--text-primary) shadow-menu"
        (mouseenter)="show()"
        (mouseleave)="scheduleClose()"
      >
        @for (line of lines(); track $index) {
          <p>{{ line }}</p>
        }
      </div>
    </ng-template>
  `,
})
export class VendorTip {
  readonly variant = input<'info' | 'pill' | 'flag'>('info');
  /** Accessible name of the icon triggers; the visible text of a pill. */
  readonly label = input.required<string>();
  readonly tone = input<Tone>('neutral');
  /** One to three short lines: what it means, where it shows publicly, who changes it. */
  readonly lines = input<readonly string[]>([]);
  readonly testId = input<string | null>(null);
  /** The flag was activated (click or Enter). */
  readonly activate = output<void>();

  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');

  protected readonly descId = `vendor-tip-${++nextId}`;
  protected readonly open = signal(false);
  protected readonly description = computed(() => this.lines().join(' '));

  protected readonly positions: ConnectedPosition[] = [
    { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 6 },
    { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -6 },
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 6 },
    { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -6 },
  ];

  protected readonly chipTone = computed(() => STATUS_CHIP_TONE[this.tone()]);
  protected readonly chipIcon = computed(() => STATUS_CHIP_ICON[this.tone()]);

  protected readonly triggerClass = computed(() => {
    const focus =
      'focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)';
    switch (this.variant()) {
      case 'pill':
        // The chip draws the status. The button around it only adds the pointer and the ring.
        return `inline-flex min-h-6 max-w-full cursor-help items-center rounded-pill ${focus}`;
      case 'flag':
        return `inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-mark text-(--accent-secondary-deep) hover:bg-(--surface-sunken) ${focus}`;
      default:
        return `inline-flex h-6 w-6 shrink-0 cursor-help items-center justify-center rounded-pill text-(--text-secondary) hover:text-(--text-primary) ${focus}`;
    }
  });

  private closeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    const document = this.document;
    const onKeydown = (event: KeyboardEvent): void => this.onDocumentKeydown(event);
    afterNextRender(() => document.addEventListener('keydown', onKeydown, true));
    this.destroyRef.onDestroy(() => {
      this.cancelClose();
      document.removeEventListener('keydown', onKeydown, true);
    });
  }

  /** Escape closes the panel from anywhere. When a panel was showing, the Escape is
   *  spent on it, so a form around the trigger does not also close. */
  private onDocumentKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' && event.key !== 'Esc') return;
    if (this.open() && this.lines().length > 0) event.preventDefault();
    this.close();
  }

  /** Focus the trigger. A flag's jump returns here when the page wants it. */
  focus(): void {
    this.trigger()?.nativeElement.focus();
  }

  protected onClick(): void {
    if (this.variant() === 'flag') {
      this.close();
      this.activate.emit();
      return;
    }
    this.cancelClose();
    this.open.update((v) => !v);
  }

  protected show(): void {
    this.cancelClose();
    this.open.set(true);
  }

  /** Grace period so the pointer can travel from the trigger onto the panel. */
  protected scheduleClose(): void {
    this.cancelClose();
    this.closeTimer = setTimeout(() => this.open.set(false), 150);
  }

  close(): void {
    this.cancelClose();
    this.open.set(false);
  }

  private cancelClose(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }
}
