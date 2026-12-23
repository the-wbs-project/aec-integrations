import {
  CdkConnectedOverlay,
  CdkOverlayOrigin,
  type ConnectedPosition,
} from '@angular/cdk/overlay';
import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import { signInHref } from '../../auth/return-path';
import { SignInDialogTrigger } from '../../auth/sign-in-dialog/sign-in-dialog-trigger';
import { AecButton } from '../../shared/button/button';
import { AecIcon } from '../../shared/icon/icon';
import {
  StackSaveMenu,
  type StackMenuFocus,
  type StackMenuItem,
  type StackMenuSection,
} from './stack-save-menu';
import { StackSaveState } from './stack-save-state';

/** Numbers each button's ids. */
let sequence = 0;

/**
 * How long a mouse rests on "Add to my stack" before the group list opens. Long enough
 * that a pointer passing over it, or a quick click, opens nothing.
 */
export const STACK_FLYOUT_OPEN_DELAY_MS = 200;
/**
 * How long the list stays after the pointer leaves the button or the list, so the
 * pointer can cross the gap between them (WCAG 1.4.13, hoverable). The Browse menu's
 * grace (`DESIGN.md`, Browse menu timing).
 */
export const STACK_FLYOUT_CLOSE_GRACE_MS = 260;

/** Which menu is open: the "In my stack" menu, or the group list of "Add to my stack". */
type OpenMenu = 'saved' | 'groups';

/** "Ungrouped": a product in no group. The stack page's own word for it. */
const UNGROUPED = $localize`:@@myStack.save.ungrouped:Ungrouped`;
/** Ids of the menu items that are not groups. A group id is a UUID, so none clash. */
const UNGROUPED_ID = 'ungrouped';
const REMOVE_ID = 'remove';
const VIEW_ID = 'view';

/**
 * The "Group" set's name for a product in more than one place. "Ungrouped" is not a
 * group, so it is named and never counted (AECI-2681).
 */
function placesHeading(held: ReadonlySet<string | null>): string {
  if (!held.has(null))
    return $localize`:@@myStack.save.groupHeadingMany:In ${held.size}:count: groups`;
  const groups = held.size - 1;
  return groups === 1
    ? $localize`:@@myStack.save.groupHeadingOneAndUngrouped:In 1 group and Ungrouped`
    : $localize`:@@myStack.save.groupHeadingManyAndUngrouped:In ${groups}:count: groups and Ungrouped`;
}

/**
 * `aec-stack-save-button`: "Add to my stack" in the product hero's actions (AECI-2218,
 * rebuilt by AECI-2508, and by AECI-2565 to the owner's ruling of 2026-12-16,
 * `docs/MY_STACK_SPEC.md` §6, `DESIGN.md` "My stack split button").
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
 *  - signed in with a list: the button below;
 *  - signed in, list off or failed: nothing.
 *
 * ── SIGNED IN ──────────────────────────────────────────────────────────────
 * One main button, the same element in both states, so focus stays on it as it changes.
 *
 *  - Not saved: "Add to my stack". A press saves at once, in no group. When the reader
 *    has groups, an attached arrow button ("Choose a group") opens a list of them:
 *    "Add to <group>" each, then "Ungrouped". The arrow opens it by click, tap, Enter,
 *    Space or the down arrow, and moves focus to its first item. With a mouse
 *    (`(hover: hover) and (pointer: fine)`), resting on the button or the arrow for
 *    {@link STACK_FLYOUT_OPEN_DELAY_MS} opens the same list without moving focus. It
 *    stays while the pointer is over the button or the list, and closes
 *    {@link STACK_FLYOUT_CLOSE_GRACE_MS} after it leaves both. Focus alone never opens
 *    it. The list opens below the button (above when there is no room), never over it,
 *    so a quick click still saves. Escape anywhere closes it, and leaves focus where it
 *    is unless focus was in the list (WCAG 1.4.13).
 *  - Saved: "In my stack", a menu button. A press never removes. Its menu holds a
 *    "Group" set when the reader has groups (each group and "Ungrouped", the current
 *    one checked), then "Remove from my stack" and "View my stack". It opens with focus
 *    on the checked group, or on "View my stack" when none is checked, so a second Enter
 *    never moves or removes the product (AECI-2681).
 *
 * The arrow is in no server render: it appears once the list has loaded and shows
 * groups. It must move nothing beside or under the row (`MY_STACK_SPEC.md` §6, CLS):
 *
 *  - below `md` the control's width is the row's (one column below 480px, equal shares
 *    from 480px), so the arrow takes its 44px from the main button. The main button then
 *    drops to 8px side padding and never wraps, so its label stays on one 44px line in
 *    the narrowest share (176px). "In my stack", with its two icons, drops to 16px for
 *    the same reason;
 *  - from `md` to `lg` the row has room to spare, so the arrow extends the control into
 *    the empty end of its line;
 *  - from `lg` the text column is narrow enough that 44px more could wrap the row, so the
 *    arrow sits out of flow just past the control's end, in the 64px column gap. The
 *    control is always the row's last item, so nothing sits there.
 *
 * The status line, Undo and "View my stack" are `aec-stack-save-status`, under the
 * actions row. Both read the hero's one `StackSaveState`.
 *
 * The host is one item of the hero's actions row, and its control grows to fill it, as
 * `aec-review-cta` does. With nothing to show (`hidden`) the host is empty and hides
 * itself, so it takes no slot in the row. Every part carries `ph-no-capture`, the menus
 * too, although the overlay renders them outside the host (AECI-2550).
 */
@Component({
  selector: 'aec-stack-save-button',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AecButton,
    AecIcon,
    CdkConnectedOverlay,
    CdkOverlayOrigin,
    SignInDialogTrigger,
    StackSaveMenu,
  ],
  // `data-md-skip`: a visitor action, not page content (AECI-1433).
  host: { class: 'ph-no-capture inline-flex empty:hidden', 'data-md-skip': '' },
  template: `
    @if (state.view() === 'reader') {
      <div
        #origin="cdkOverlayOrigin"
        #anchor
        cdkOverlayOrigin
        class="relative flex min-w-0 grow"
        (pointerenter)="pointerEnter($event)"
        (pointerleave)="pointerLeave()"
        data-testid="stack-save-control"
      >
        <button
          #toggle
          aecButton
          type="button"
          [id]="buttonId"
          [class]="mainClass()"
          [variant]="variant()"
          [attr.aria-haspopup]="state.inStack() ? 'menu' : null"
          [attr.aria-expanded]="state.inStack() ? (open() === 'saved' ? 'true' : 'false') : null"
          [attr.aria-controls]="open() === 'saved' ? menuId : null"
          [attr.aria-busy]="state.busy() ? 'true' : null"
          (click)="pressMain()"
          (keydown)="mainKeydown($event)"
          data-testid="stack-save-button"
        >
          @if (state.inStack()) {
            <aec-icon name="check" decorative [size]="4" />
            <span i18n="@@myStack.save.inMyStack">In my stack</span>
            <aec-icon name="chevron-down" decorative [size]="4" />
          } @else {
            <span i18n="@@myStack.save.add">Add to my stack</span>
          }
        </button>
        @if (showArrow()) {
          <button
            #arrow
            aecButton
            iconOnly
            type="button"
            [id]="arrowId"
            [variant]="variant()"
            class="rounded-s-none! border-s-0! aria-expanded:bg-(--surface-on-brand-wash-hover) lg:absolute lg:start-full lg:top-0"
            [attr.aria-label]="chooseGroupLabel"
            aria-haspopup="menu"
            [attr.aria-expanded]="open() === 'groups' ? 'true' : 'false'"
            [attr.aria-controls]="open() === 'groups' ? menuId : null"
            (click)="pressArrow()"
            (keydown)="arrowKeydown($event)"
            data-testid="stack-save-choose-group"
          >
            <aec-icon name="chevron-down" decorative [size]="4" />
          </button>
        }
      </div>

      <ng-template
        cdkConnectedOverlay
        [cdkConnectedOverlayOrigin]="origin"
        [cdkConnectedOverlayOpen]="open() !== null"
        [cdkConnectedOverlayPositions]="positions"
        cdkConnectedOverlayFlexibleDimensions
        cdkConnectedOverlayGrowAfterOpen
        [cdkConnectedOverlayMinHeight]="menuMinHeight"
        [cdkConnectedOverlayViewportMargin]="menuMargin"
        cdkConnectedOverlayPanelClass="ph-no-capture"
        (overlayOutsideClick)="outsideClick($event)"
        (detach)="close()"
      >
        <aec-stack-save-menu
          [menuId]="menuId"
          [labelledBy]="open() === 'groups' ? arrowId : buttonId"
          [sections]="sections()"
          [testId]="open() === 'groups' ? 'stack-save-groups' : 'stack-save-menu'"
          [initialFocus]="focusOnOpen()"
          (picked)="pick($event)"
          (keydown)="menuKeydown($event)"
          (pointerenter)="pointerEnter($event)"
          (pointerleave)="pointerLeave()"
        />
      </ng-template>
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
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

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

  private readonly id = ++sequence;
  protected readonly buttonId = `aec-stack-save-${this.id}`;
  protected readonly arrowId = `aec-stack-save-groups-${this.id}`;
  protected readonly menuId = `aec-stack-save-menu-${this.id}`;

  protected readonly chooseGroupLabel = $localize`:@@myStack.save.chooseGroup:Choose a group`;

  /** The open menu, or `null`. */
  protected readonly open = signal<OpenMenu | null>(null);
  /** True when hover opened the group list: it closes when the pointer leaves. */
  private hoverOpened = false;
  /** Where focus goes when the menu draws, or nowhere (hover). */
  protected readonly focusOnOpen = signal<StackMenuFocus | null>(null);
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly toggleRef = viewChild<ElementRef<HTMLElement>>('toggle');
  private readonly arrowRef = viewChild<ElementRef<HTMLElement>>('arrow');
  private readonly anchorRef = viewChild<ElementRef<HTMLElement>>('anchor');
  private readonly menu = viewChild(StackSaveMenu);

  /** The arrow and its list: a signed-in reader with groups, before the product is saved. */
  protected readonly showArrow = computed(
    () => !this.state.inStack() && this.state.groups().length > 0,
  );

  protected readonly mainClass = computed(() =>
    this.showArrow()
      ? 'min-w-0 grow rounded-e-none! whitespace-nowrap max-md:px-2!'
      : 'min-w-0 grow whitespace-nowrap aria-expanded:bg-(--surface-on-brand-wash-hover) max-md:px-4!',
  );

  /**
   * Below the button, or above it when there is no room. Never over it. When neither side
   * holds the whole menu, it takes the side with more room, is cut to that room and
   * scrolls (AECI-2681).
   */
  protected readonly positions: ConnectedPosition[] = [
    {
      originX: 'start',
      originY: 'bottom',
      overlayX: 'start',
      overlayY: 'top',
      offsetY: 4,
    },
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
    {
      originX: 'start',
      originY: 'top',
      overlayX: 'start',
      overlayY: 'bottom',
      offsetY: -4,
    },
    { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
  ];
  /** The least height a side must offer: one 44px item and the menu's padding. */
  protected readonly menuMinHeight = 60;
  /**
   * Keeps the menu 8px off each edge of the screen. The CDK does not count the 4px
   * `offsetY` when it cuts the height, so top and bottom add it.
   */
  protected readonly menuMargin = { top: 12, bottom: 12, start: 8, end: 8 };

  /** The open menu's entries. */
  protected readonly sections = computed<readonly StackMenuSection[]>(() =>
    this.open() === 'groups' ? this.groupSections() : this.savedSections(),
  );

  constructor() {
    effect(() => this.state.registerToggle(this.toggleRef()?.nativeElement ?? null));
    // A menu that no longer fits the state closes: the list for "Add to my stack" once
    // the product is saved, the "In my stack" menu once it is removed.
    effect(() => {
      const inStack = this.state.inStack();
      const arrow = this.showArrow();
      untracked(() => {
        const open = this.open();
        if ((open === 'saved' && !inStack) || (open === 'groups' && !arrow)) this.close();
      });
    });
    afterNextRender(() => void this.state.reconcile(this.productId()));

    // Escape anywhere closes an open menu (WCAG 1.4.13, dismissible). Focus goes back
    // to the trigger only when it was in the menu: a hover-opened list leaves it be.
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' && event.key !== 'Esc') return;
      if (this.open() === null) return;
      const hadFocus = this.menu()?.hasFocus() ?? false;
      const trigger = this.trigger();
      event.preventDefault();
      this.close();
      if (hadFocus) trigger?.focus();
    };
    afterNextRender(() => this.document.addEventListener('keydown', onKeydown, true));
    this.destroyRef.onDestroy(() => {
      this.clearTimers();
      this.document.removeEventListener('keydown', onKeydown, true);
    });
  }

  /** The main button: save, or open the "In my stack" menu. */
  protected pressMain(): void {
    if (this.state.inStack()) {
      if (this.open() === 'saved') this.close();
      else this.openMenu('saved', 'current');
      return;
    }
    this.close();
    void this.state.add();
  }

  protected mainKeydown(event: KeyboardEvent): void {
    if (!this.state.inStack()) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.openMenu('saved', event.key === 'ArrowDown' ? 'current' : 'last');
    }
  }

  /** The arrow: open the group list and focus its first item, or close it. */
  protected pressArrow(): void {
    if (this.open() === 'groups' && !this.hoverOpened) {
      this.close();
      return;
    }
    this.openMenu('groups', 'first');
  }

  protected arrowKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.openMenu('groups', event.key === 'ArrowDown' ? 'first' : 'last');
    }
  }

  /**
   * Tab from inside a menu closes it. Focus goes to the trigger first, so the Tab then
   * moves on from the trigger, in page order, not from the overlay at the page's end.
   */
  protected menuKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return;
    const trigger = this.trigger();
    this.close();
    trigger?.focus();
  }

  /** A mouse rests on the control or the list: open the group list after a delay. */
  protected pointerEnter(event: PointerEvent): void {
    this.cancelClose();
    if (event.pointerType !== 'mouse' || !this.showArrow() || !this.canHover()) return;
    if (this.open() !== null || this.openTimer !== null) return;
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      if (this.open() !== null || !this.showArrow() || this.state.busy()) return;
      this.hoverOpened = true;
      this.focusOnOpen.set(null);
      this.open.set('groups');
    }, STACK_FLYOUT_OPEN_DELAY_MS);
  }

  /** The pointer left the control or the list: a hover-opened list closes after a grace. */
  protected pointerLeave(): void {
    this.cancelOpen();
    if (!this.hoverOpened || this.open() === null) return;
    this.cancelClose();
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      if (this.hoverOpened) this.close();
    }, STACK_FLYOUT_CLOSE_GRACE_MS);
  }

  /** A press outside the menu closes it. A press on the control is the control's own. */
  protected outsideClick(event: MouseEvent): void {
    const target = event.target as Node | null;
    if (target && this.anchorRef()?.nativeElement.contains(target)) return;
    this.close();
  }

  protected pick(id: string): void {
    const which = this.open();
    this.close();
    // The item is about to go. The main button stays, whatever the pick does to it.
    this.toggleRef()?.nativeElement.focus();
    if (which === 'groups') {
      if (id === UNGROUPED_ID) void this.state.add(null);
      else void this.state.add(id, this.labelOf(id));
      return;
    }
    if (id === REMOVE_ID) void this.state.remove();
    else if (id === VIEW_ID) return;
    else if (id === UNGROUPED_ID) void this.state.moveTo(null);
    else void this.state.moveTo(id, this.labelOf(id));
  }

  protected close(): void {
    this.clearTimers();
    this.hoverOpened = false;
    this.open.set(null);
  }

  private openMenu(which: OpenMenu, focus: StackMenuFocus): void {
    this.clearTimers();
    this.hoverOpened = false;
    const menu = this.menu();
    if (menu && this.open() === which) {
      // Already drawn (opened by hover): move focus in now.
      menu.focusOn(focus);
      return;
    }
    // Drawn on the next render: the menu moves focus in itself, once its items exist.
    // A later key before then replaces the request, so the last key wins.
    this.focusOnOpen.set(focus);
    this.open.set(which);
  }

  /** The control the open menu belongs to: the arrow for the group list, else the main button. */
  private trigger(): HTMLElement | null {
    const ref = this.open() === 'groups' ? this.arrowRef() : this.toggleRef();
    return ref?.nativeElement ?? this.toggleRef()?.nativeElement ?? null;
  }

  private labelOf(groupId: string): string | null {
    return this.state.groups().find((g) => g.id === groupId)?.label ?? null;
  }

  /** "Add to <group>" each, then "Ungrouped". */
  private groupSections(): readonly StackMenuSection[] {
    const items: StackMenuItem[] = this.state.groups().map((g) => ({
      kind: 'action',
      id: g.id,
      label: $localize`:@@myStack.save.addToGroup:Add to ${g.label}:group:`,
    }));
    items.push({ kind: 'action', id: UNGROUPED_ID, label: UNGROUPED });
    return [{ id: 'groups', items }];
  }

  /**
   * The "In my stack" menu. The "Group" set shows where the product sits. A product in
   * more than one place has no single answer, so no choice is ticked and the set's name
   * says where it is ({@link placesHeading}). Choosing one leaves it in that place only.
   */
  private savedSections(): readonly StackMenuSection[] {
    const sections: StackMenuSection[] = [];
    const groups = this.state.groups();
    if (groups.length > 0) {
      const held = new Set(this.state.placements().map((i) => i.group_id));
      const single = held.size === 1;
      const choices: { id: string | null; label: string }[] = [
        ...groups.map((g) => ({ id: g.id, label: g.label })),
        { id: null, label: UNGROUPED },
      ];
      sections.push({
        id: 'group',
        heading: single ? $localize`:@@myStack.save.groupHeading:Group` : placesHeading(held),
        items: choices.map((c) => ({
          kind: 'radio',
          id: c.id ?? UNGROUPED_ID,
          label: c.label,
          checked: single && held.has(c.id),
        })),
      });
    }
    sections.push({
      id: 'actions',
      items: [
        {
          kind: 'action',
          id: REMOVE_ID,
          label: $localize`:@@myStack.save.remove:Remove from my stack`,
          destructive: true,
        },
        {
          kind: 'link',
          id: VIEW_ID,
          label: $localize`:@@myStack.save.view:View my stack`,
          href: '/account/stack',
        },
      ],
    });
    return sections;
  }

  private canHover(): boolean {
    const view = this.document.defaultView;
    return view?.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false;
  }

  private cancelOpen(): void {
    if (this.openTimer !== null) clearTimeout(this.openTimer);
    this.openTimer = null;
  }

  private cancelClose(): void {
    if (this.closeTimer !== null) clearTimeout(this.closeTimer);
    this.closeTimer = null;
  }

  private clearTimers(): void {
    this.cancelOpen();
    this.cancelClose();
  }
}
