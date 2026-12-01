import { DOCUMENT, DestroyRef, Directive, ElementRef, inject, signal } from '@angular/core';

/**
 * Open/close behaviour shared by the nav dropdowns: the public Browse menu
 * (`browse-menu.ts`, AECI-1774) and the admin console's row
 * (`admin/admin-nav-dropdown.ts`). Factored out so they behave alike; a row where
 * one dropdown opens on hover and another only on click reads as a bug. A future
 * row dropdown must extend it (DESIGN.md §5 "Portal and admin rows").
 *
 * The contract:
 *   - pointer: hovering the host opens, leaving closes. An implementor may set
 *     `openDelayMs` and `closeGraceMs`. The grace lets the pointer cross a gap
 *     between the trigger and the panel (WCAG 1.4.13 "hoverable"). Both default
 *     to 0. The Browse menu and the admin row both close after 260ms
 *     (AECI-1813);
 *   - a click on the trigger of a panel that hover opened keeps it open: the
 *     click claims the panel, and the next click closes it (AECI-2099). Without
 *     this, a pointer user who points and then clicks sees the panel open and
 *     shut again;
 *   - a press that is dragged off and released outside the host counts as the
 *     pointer leaving (WCAG 2.5.2, AECI-2120). A link is draggable, and the
 *     browser sends no `mouseleave` during a native drag, so without this the
 *     panel stayed open after the drop;
 *   - keyboard: Escape inside the host closes and returns focus to the trigger
 *     element (link or button), and focus leaving the host closes. Escape
 *     anywhere else on the page closes an open panel and leaves focus where it
 *     is, so a hover-opened panel can be dismissed without moving the pointer
 *     (WCAG 1.4.13 "dismissible", AECI-2119).
 *
 * A selector-less `@Directive` purely for inheritance — Angular carries the
 * `host` listeners down to the subclass, so subclasses declare only their own
 * host classes. Never add this to an `imports` array.
 *
 * Implementors must render the trigger control (the link or button carrying
 * `aria-expanded`) as the first `[aria-expanded]` element inside the host, so
 * Escape can return focus to it. The selector does not use `aria-haspopup`:
 * the Browse trigger is disclosure navigation and carries none (DESIGN.md §5).
 */
@Directive({
  host: {
    '(mouseenter)': 'onPointerEnter()',
    '(mouseleave)': 'onPointerLeave()',
    '(focusout)': 'onFocusOut($event)',
    '(pointerdown)': 'onPressStart()',
    '(dragend)': 'onDragEnd($event)',
    '(keydown.escape)': 'onEscape($event)',
    '(document:keydown.escape)': 'onDocumentEscape($event)',
  },
})
export abstract class NavDisclosure {
  private readonly openSig = signal(false);
  protected readonly isOpen = this.openSig.asReadonly();

  /**
   * True between a pointer press inside the host and its release, wherever the
   * release lands. Safari never focuses a link or button on click: the mousedown
   * blurs whatever had focus and focus goes to `<body>` (`relatedTarget` null).
   * With focus on the trigger (after a Tab), that blur closed the panel within
   * the press, so the release landed on whatever was under it and the click on a
   * panel link was lost.
   */
  protected pressInside = false;

  /** Hover-open delay. 0 opens at once. */
  protected readonly openDelayMs: number = 0;
  /** Close grace after the pointer leaves the host. 0 closes at once. */
  protected readonly closeGraceMs: number = 0;

  /**
   * True while the open panel is one that hover opened and no click has claimed
   * yet. A click on the trigger then keeps it open instead of toggling it shut.
   */
  private openedByHover = false;

  private hoverTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly disclosureHost = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly document = inject(DOCUMENT);

  /**
   * Ends a press wherever it is released. Listening on the document, and only
   * while a press is in progress, catches a release outside the host, which the
   * host's own `pointerup` never sees (AECI-2120).
   */
  private readonly endPress = (): void => {
    this.pressInside = false;
    this.stopPressListeners();
  };

  /** A pending hover timer or press listener never outlives the component. */
  private readonly destroyRef = inject(DestroyRef);

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.clearHoverTimer();
      this.stopPressListeners();
    });
  }

  protected open(): void {
    this.clearHoverTimer();
    this.openedByHover = false;
    this.openSig.set(true);
  }

  protected close(): void {
    this.clearHoverTimer();
    this.pressInside = false;
    this.openedByHover = false;
    this.openSig.set(false);
  }

  /**
   * The trigger's click. A panel that hover opened stays open: the click claims
   * it, so the next click closes it (AECI-2099).
   */
  protected toggle(): void {
    this.clearHoverTimer();
    if (this.isOpen() && this.openedByHover) {
      this.openedByHover = false;
      return;
    }
    this.openedByHover = false;
    this.openSig.update((v) => !v);
  }

  /** Pointer entered the host: open, after the delay if one is set. */
  protected onPointerEnter(): void {
    this.clearHoverTimer();
    // Back inside the close grace: keep the panel, and how it was opened.
    if (this.isOpen()) return;
    if (this.openDelayMs <= 0) {
      this.openFromHover();
      return;
    }
    this.hoverTimer = setTimeout(() => this.openFromHover(), this.openDelayMs);
  }

  /** Pointer left the host: close, after the grace if one is set. */
  protected onPointerLeave(): void {
    this.clearHoverTimer();
    if (this.closeGraceMs <= 0) {
      this.close();
      return;
    }
    this.hoverTimer = setTimeout(() => this.close(), this.closeGraceMs);
  }

  private openFromHover(): void {
    this.open();
    this.openedByHover = true;
  }

  private clearHoverTimer(): void {
    if (this.hoverTimer !== undefined) clearTimeout(this.hoverTimer);
    this.hoverTimer = undefined;
  }

  /** A press began inside the host. It ends at the next release or cancel, anywhere. */
  protected onPressStart(): void {
    this.pressInside = true;
    this.stopPressListeners();
    this.document.addEventListener('pointerup', this.endPress, true);
    this.document.addEventListener('pointercancel', this.endPress, true);
  }

  private stopPressListeners(): void {
    this.document.removeEventListener('pointerup', this.endPress, true);
    this.document.removeEventListener('pointercancel', this.endPress, true);
  }

  /**
   * A drag that started inside the host ended (AECI-2120). The browser sends no
   * `mouseleave` while a link is dragged, so when the drop is outside the host
   * this is the pointer leaving. Firefox reports a zero drop point on `dragend`;
   * with no point to test, the drop counts as outside.
   */
  protected onDragEnd(event: DragEvent): void {
    this.endPress();
    const host = event.currentTarget as HTMLElement;
    const { clientX: x, clientY: y } = event;
    const known = (x !== 0 || y !== 0) && typeof this.document.elementFromPoint === 'function';
    const under = known ? this.document.elementFromPoint(x, y) : null;
    if (!under || !host.contains(under)) this.onPointerLeave();
  }

  /**
   * Close when focus leaves the host entirely (e.g. Tab past the last link). A
   * blur to nowhere during a press inside the host is Safari's click behaviour
   * (see `pressInside`), not focus leaving, so it keeps the panel open.
   */
  protected onFocusOut(event: FocusEvent): void {
    const host = event.currentTarget as HTMLElement;
    const to = event.relatedTarget as Node | null;
    if (to === null && this.pressInside) return;
    if (!host.contains(to)) this.close();
  }

  /** Escape closes the panel and returns focus to the disclosure trigger. */
  protected onEscape(event: Event): void {
    if (!this.isOpen()) return;
    this.close();
    const host = event.currentTarget as HTMLElement;
    host.querySelector<HTMLElement>('[aria-expanded]')?.focus();
  }

  /**
   * Escape anywhere else on the page closes an open panel, and focus stays where
   * it is (WCAG 1.4.13 "dismissible", AECI-2119). A hover-opened panel has no
   * focus inside it, so the host's own listener never hears that Escape. An
   * Escape inside the host is `onEscape`'s: it closes and returns focus.
   */
  protected onDocumentEscape(event: Event): void {
    if (!this.isOpen()) return;
    if (this.disclosureHost.nativeElement.contains(event.target as Node | null)) return;
    this.close();
  }
}
