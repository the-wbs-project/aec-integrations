import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  input,
  output,
  viewChildren,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AecIcon } from '../../shared/icon/icon';

/**
 * One entry of a My stack menu.
 *
 *  - `radio`: one choice of a single-choice set (`menuitemradio`), with a tick when
 *    `checked`.
 *  - `action`: a plain command (`menuitem`). `destructive` reads in the error colour.
 *  - `link`: a `menuitem` that navigates in the app (`routerLink`).
 */
export type StackMenuItem =
  | {
      readonly kind: 'radio';
      readonly id: string;
      readonly label: string;
      readonly checked: boolean;
    }
  | {
      readonly kind: 'action';
      readonly id: string;
      readonly label: string;
      readonly destructive?: boolean;
    }
  | { readonly kind: 'link'; readonly id: string; readonly label: string; readonly href: string };

/** A run of entries. Sections after the first sit under a rule (`role="separator"`). */
export interface StackMenuSection {
  readonly id: string;
  /** A visible overline and the `group`'s name. Unset, the entries are not grouped. */
  readonly heading?: string;
  readonly items: readonly StackMenuItem[];
}

/**
 * `aec-stack-save-menu`: the list inside the product hero's My stack menus (AECI-2565,
 * `MY_STACK_SPEC.md` §6, `DESIGN.md` "My stack split button").
 *
 * An ARIA menu (`role="menu"`), not the row actions menu's list of buttons, because it
 * holds a single-choice set (`menuitemradio`) that a list of buttons cannot say. The
 * keys are the WAI-ARIA menu button pattern's: Up and Down move and wrap, Home and End
 * jump, Enter and Space choose. Escape and Tab belong to the host
 * (`aec-stack-save-button`), which also hears Escape when focus is not in the menu.
 * Every item is `tabindex="-1"`, and so is the menu itself, which only hears the keys. A menu opened by a press or a key moves focus to its
 * first or last item once it has drawn ({@link initialFocus}), and the host moves focus
 * into a menu already open with {@link focusFirst} or {@link focusLast}. A menu opened
 * by hover takes no focus.
 *
 * Hand-built on purpose. `@angular/cdk/menu` and `@angular/aria/menu` share a module
 * with the header's eager combobox and would pin it into the initial bundle (ADR 0010,
 * amendment 2026-10-16, `RowActionsMenu`'s header).
 *
 * The host renders it in a CDK overlay, outside its own `ph-no-capture` host, so the
 * list carries the class itself: group names are in it (AECI-2550).
 */
@Component({
  selector: 'aec-stack-save-menu',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecIcon, RouterLink],
  host: { class: 'ph-no-capture block' },
  template: `
    <div
      role="menu"
      tabindex="-1"
      [id]="menuId()"
      [attr.aria-labelledby]="labelledBy()"
      class="aec-popover flex max-h-[min(26rem,70vh)] w-max max-w-[min(20rem,calc(100vw-2rem))] min-w-[14rem] flex-col overflow-y-auto p-2 text-start whitespace-normal"
      (keydown)="onKeydown($event)"
      [attr.data-testid]="testId()"
    >
      @for (section of sections(); track section.id; let first = $first) {
        @if (!first) {
          <div role="separator" class="my-1 border-t border-(--border-default)"></div>
        }
        <div
          [attr.role]="section.heading ? 'group' : 'none'"
          [attr.aria-label]="section.heading ?? null"
          class="flex flex-col gap-0.5"
        >
          @if (section.heading) {
            <p
              aria-hidden="true"
              class="aec-overline px-3 pt-1 pb-1 text-(--text-secondary)"
              [attr.data-testid]="testId() + '-heading'"
            >
              {{ section.heading }}
            </p>
          }
          @for (item of section.items; track item.id) {
            @switch (item.kind) {
              @case ('radio') {
                <button
                  #entry
                  type="button"
                  role="menuitemradio"
                  tabindex="-1"
                  [attr.aria-checked]="item.checked ? 'true' : 'false'"
                  [class]="itemClass"
                  (click)="picked.emit(item.id)"
                  [attr.data-testid]="testId() + '-' + item.id"
                >
                  <span class="inline-flex size-4 shrink-0 text-(--accent-primary)">
                    @if (item.checked) {
                      <aec-icon name="check" decorative [size]="4" />
                    }
                  </span>
                  <span class="min-w-0 break-words">{{ item.label }}</span>
                </button>
              }
              @case ('link') {
                <a
                  #entry
                  role="menuitem"
                  tabindex="-1"
                  [routerLink]="item.href"
                  [class]="itemClass"
                  (click)="picked.emit(item.id)"
                  [attr.data-testid]="testId() + '-' + item.id"
                  >{{ item.label }}</a
                >
              }
              @default {
                <button
                  #entry
                  type="button"
                  role="menuitem"
                  tabindex="-1"
                  [class]="item.destructive ? destructiveItemClass : itemClass"
                  (click)="picked.emit(item.id)"
                  [attr.data-testid]="testId() + '-' + item.id"
                >
                  {{ item.label }}
                </button>
              }
            }
          }
        </div>
      }
    </div>
  `,
})
export class StackSaveMenu {
  readonly menuId = input.required<string>();
  /** The trigger's id: the menu takes its name. */
  readonly labelledBy = input.required<string>();
  readonly sections = input.required<readonly StackMenuSection[]>();
  readonly testId = input('stack-save-menu');
  /**
   * Where focus goes once the menu has drawn: its first or last item (opened by a press
   * or a key), or nowhere (opened by hover, which must not move focus).
   */
  readonly initialFocus = input<'first' | 'last' | null>(null);
  /** The chosen item's id, inside its click. */
  readonly picked = output<string>();

  private readonly entries = viewChildren<ElementRef<HTMLElement>>('entry');

  constructor() {
    afterNextRender(() => {
      const focus = this.initialFocus();
      if (focus === 'first') this.focusFirst();
      else if (focus === 'last') this.focusLast();
    });
  }

  focusFirst(): void {
    this.focusAt(0);
  }

  focusLast(): void {
    this.focusAt(this.entries().length - 1);
  }

  /** True when focus is on one of this menu's items. */
  hasFocus(): boolean {
    const active = this.entries()[0]?.nativeElement.ownerDocument.activeElement ?? null;
    return this.entries().some((e) => e.nativeElement === active);
  }

  protected onKeydown(event: KeyboardEvent): void {
    const items = this.entries().map((e) => e.nativeElement);
    if (items.length === 0) return;
    const at = items.indexOf(event.target as HTMLElement);
    switch (event.key) {
      case 'ArrowDown':
        this.focusAt(at < 0 || at === items.length - 1 ? 0 : at + 1);
        break;
      case 'ArrowUp':
        this.focusAt(at <= 0 ? items.length - 1 : at - 1);
        break;
      case 'Home':
      case 'PageUp':
        this.focusAt(0);
        break;
      case 'End':
      case 'PageDown':
        this.focusAt(items.length - 1);
        break;
      case ' ':
        // A link does not act on Space by itself. A button does, on key up, so the
        // default is left alone for it.
        if (at >= 0 && items[at]!.tagName === 'A') items[at]!.click();
        else return;
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  private focusAt(index: number): void {
    this.entries()[index]?.nativeElement.focus();
  }

  /**
   * A menu item: the row actions menu's recipe (`RowActionsMenu`), on the white menu
   * surface, so the ring is Forest, never the hero's Bone.
   */
  protected readonly itemClass =
    'flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-mark px-3 py-2 text-start text-t-14 text-(--text-primary) no-underline hover:bg-(--surface-sunken) hover:text-(--accent-primary) hover:no-underline focus:bg-(--surface-sunken) focus-visible:outline-3 focus-visible:outline-offset-[-3px] focus-visible:outline-(--accent-primary)';
  /** "Remove from my stack": the same recipe in the error colour, held on hover. */
  protected readonly destructiveItemClass =
    'flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-mark px-3 py-2 text-start text-t-14 text-(--status-error) hover:bg-(--surface-sunken) focus:bg-(--surface-sunken) focus-visible:outline-3 focus-visible:outline-offset-[-3px] focus-visible:outline-(--accent-primary)';
}
