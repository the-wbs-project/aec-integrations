import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  input,
  output,
  viewChild,
} from '@angular/core';
import { BrnPopover, BrnPopoverContent, BrnPopoverTrigger } from '@spartan-ng/brain/popover';

import { AecButton } from '../button/button';
import { AecIcon } from '../icon/icon';
import { NewTabIcon } from '../new-tab-icon/new-tab-icon';

/** Numbers each trigger's default `id`. */
let triggerSequence = 0;

/** One item in a row's Actions menu. `destructive` reads in the error colour. */
export interface RowAction {
  readonly id: string;
  readonly label: string;
  readonly destructive?: boolean;
  /**
   * A link, not a button: opens this address in a new tab, with the "(opens in a new
   * tab)" note inside the anchor. A click closes the menu and emits nothing.
   */
  readonly href?: string;
  /**
   * A line of text in place of an item, saying why an action is missing. It takes no
   * focus and emits nothing.
   */
  readonly note?: boolean;
  /** A rule above this entry, to set its group apart from the items before it. */
  readonly divided?: boolean;
}

/**
 * The per-row Actions menu (AECI-2213, `DESIGN.md` "Row actions menu"): one button that
 * opens a list of plain buttons, so a table row stays a row. Lifted from the Billing
 * tab's per-subscription menu (AECI-1391). Three tables use it, so their menus behave
 * alike (the Same-Behavior Rule): the Billing tab, the owner's data flows and, since
 * AECI-2214, the admin vendor Products tab. It lives in `shared/` so the admin console
 * can import it.
 *
 * ── THE TRIGGER ────────────────────────────────────────────────────────────
 * A ghost icon button (`more-vertical`) by default. With `triggerText` it is a compact
 * secondary button reading that word with a chevron, the admin Products tab's
 * "Actions" button (ruled on AECI-2202). Either way its accessible name is `label`,
 * which starts with the visible word. `triggerId` gives it an id, for a host that
 * finds it again after a refetch re-renders the row.
 *
 * ── THE MENU ───────────────────────────────────────────────────────────────
 * A `BrnPopover`, the pattern of the header's `layout/user-menu.ts`: CDK overlay (so
 * a sideways-scrolling table does not clip it), focus trap, Tab between items, Escape
 * and outside-click close, focus back to the trigger, and `aria-haspopup` /
 * `aria-expanded` on the trigger. No `role="menu"` and no roving tabindex: the items
 * are buttons in a labelled list.
 *
 * Not `@angular/aria/menu` (ADR 0010's row for application menus) and not
 * `@angular/cdk/menu`. The header's eager combobox already imports a module that each
 * of them shares, and esbuild then keeps that whole module in `main`: Aria's menu
 * patterns, or CDK's list key manager (+7.8 kB raw). That cost lands on every public
 * page and breaks the 1.05 MB initial budget. `BrnPopover` is already eager, so this
 * menu adds nothing there. ADR 0010's 2026-10-16 amendment records the exception.
 *
 * ── PICKING AN ITEM ────────────────────────────────────────────────────────
 * A click moves focus to the trigger, closes the popover, then emits `picked`. The
 * focus move comes first: a dialog the host opens from `picked` saves the focused
 * element and hands focus back to it on close, and the menu item is about to be
 * destroyed. `picked` fires inside the click, so the host may call `BrnDialog.open()`
 * from it (never from an `effect()`, NG0602).
 */
@Component({
  selector: 'aec-row-actions-menu',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecButton, AecIcon, BrnPopover, BrnPopoverContent, BrnPopoverTrigger, NewTabIcon],
  host: { class: 'inline-flex' },
  template: `
    <button
      #triggerEl
      aecButton
      [variant]="triggerText() ? 'secondary' : 'ghost'"
      [compact]="!!triggerText()"
      [iconOnly]="!triggerText()"
      type="button"
      brnPopoverTrigger
      [brnPopoverTriggerFor]="actionsMenu"
      [id]="triggerId()"
      [attr.aria-label]="label()"
      [class]="triggerClass"
      [attr.data-testid]="testId() + '-trigger'"
    >
      @if (triggerText(); as text) {
        <span>{{ text }}</span>
        <aec-icon name="chevron-down" decorative />
      } @else {
        <aec-icon name="more-vertical" decorative />
      }
    </button>

    <!-- The overlay pane is role="dialog", so it takes the same name as the list. -->
    <brn-popover
      #actionsMenu="brnPopover"
      class="contents"
      align="end"
      [sideOffset]="4"
      [aria-label]="label()"
    >
      <ng-template brnPopoverContent>
        <ul
          [attr.aria-label]="label()"
          class="aec-popover m-0 flex min-w-[12rem] list-none flex-col gap-1 p-2 text-start whitespace-normal"
          [attr.data-testid]="testId() + '-menu'"
        >
          @for (action of actions(); track action.id) {
            <li [class]="action.divided ? dividedClass : ''">
              @if (action.note) {
                <p [class]="noteClass" [attr.data-testid]="testId() + '-' + action.id">
                  {{ action.label }}
                </p>
              } @else if (action.href) {
                <a
                  [href]="action.href"
                  target="_blank"
                  rel="noopener"
                  [class]="itemClass"
                  (click)="close()"
                  [attr.data-testid]="testId() + '-' + action.id"
                >
                  <span>{{ action.label }}</span>
                  <aec-new-tab-icon />
                </a>
              } @else {
                <button
                  type="button"
                  (click)="pick(action.id)"
                  [class]="action.destructive ? destructiveItemClass : itemClass"
                  [attr.data-testid]="testId() + '-' + action.id"
                >
                  {{ action.label }}
                </button>
              }
            </li>
          }
        </ul>
      </ng-template>
    </brn-popover>
  `,
})
export class RowActionsMenu {
  /** The trigger's accessible name, also the list's: "Actions for {thing}". */
  readonly label = input.required<string>();
  /** The items, in order. Put a destructive item last. */
  readonly actions = input.required<readonly RowAction[]>();
  /** The `data-testid` prefix: `{testId}-trigger`, `{testId}-menu`, `{testId}-{id}`. */
  readonly testId = input('row-actions');
  /** A visible word on the trigger ("Actions"). Unset, the trigger is an icon. */
  readonly triggerText = input<string>();
  /**
   * The trigger's `id`, for a host that focuses it again after a refetch. Bound to the
   * popover trigger's own `id` input, which otherwise generates one.
   */
  readonly triggerId = input(`aec-row-actions-${++triggerSequence}`);
  /** The id of the picked item, emitted inside its click. */
  readonly picked = output<string>();

  private readonly popover = viewChild(BrnPopover);
  private readonly triggerEl = viewChild<ElementRef<HTMLButtonElement>>('triggerEl');

  /** Focus the trigger, for a host that needs focus back on the row. */
  focus(): void {
    this.triggerEl()?.nativeElement.focus();
  }

  protected pick(id: string): void {
    this.focus();
    this.popover()?.close();
    this.picked.emit(id);
  }

  /** A link item's click: the new tab opens, and the menu closes behind it. */
  protected close(): void {
    this.popover()?.close();
  }

  /** The trigger keeps a sunken fill while its menu is open. */
  protected readonly triggerClass = 'gap-1 aria-expanded:bg-(--surface-sunken)';
  /**
   * A menu item: the header account menu's item recipe (`layout/user-menu.ts`). It
   * stays a native button, because a menu row is not a button look: full width, text
   * at the start, no frame. A link item takes it too, with its new-tab glyph in line.
   */
  protected readonly itemClass =
    'flex min-h-11 w-full cursor-pointer items-center gap-1 rounded-mark px-3 py-2 text-start text-t-14 text-(--text-primary) no-underline hover:bg-(--surface-sunken) hover:text-(--accent-primary) focus:bg-(--surface-sunken) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)';
  /** A destructive item: the same recipe in the error colour, which also holds on hover. */
  protected readonly destructiveItemClass =
    'flex min-h-11 w-full cursor-pointer items-center gap-1 rounded-mark px-3 py-2 text-start text-t-14 text-(--status-error) hover:bg-(--surface-sunken) focus:bg-(--surface-sunken) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)';
  /** A note entry: secondary text at the items' inset, not an item. */
  protected readonly noteClass = 'px-3 py-2 text-t-13 text-(--text-secondary)';
  /** The rule above a `divided` entry. */
  protected readonly dividedClass = 'mt-1 border-t border-(--border-default) pt-1';
}
