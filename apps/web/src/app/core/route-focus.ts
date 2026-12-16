/**
 * Where keyboard focus goes after a client-side navigation (AECI-1855).
 *
 * A link that leaves the page it sits on (a card, a breadcrumb, a Browse menu
 * destination, a mobile menu link) is removed or hidden by the navigation, so the
 * browser drops focus to `<body>`. A keyboard or screen-reader user then starts the
 * new page from nowhere and hears nothing. A full page load would have started
 * them at the top of the new document.
 *
 * The policy: after a navigation that changes the path, focus moves to the new
 * page's `h1`, or to `<main id="main">` when the page has no visible `h1` yet.
 * The heading names the page, so a screen reader announces it. `<main>` is the
 * skip link's target. The focus never scrolls (`preventScroll`), so it cannot
 * fight the router's scroll reset or Back's scroll restore.
 *
 * It leaves focus alone when:
 *   - only the query or the fragment changed. A listing filter, sort or page keeps
 *     focus on the control, and a section link's target is focused by
 *     `ScrollMarginViewportScroller`;
 *   - the new page put focus somewhere itself, inside `<main>` or a dialog (a form
 *     that focuses its success heading, a page that focuses its search box);
 *   - focus is on a link inside a persistent section row marked `data-route-focus-keep`
 *     (the admin section row, the vendor portal nav) and that link is still on screen.
 *     The row and the heading above it stay put across the navigation, so the reader
 *     keeps their place in the row (Chris's ruling on AECI-1855, option A);
 *   - it is the initial (hydration) navigation.
 *
 * Back and Forward (AECI-2009). The router puts the page back at the scroll position
 * the reader left it at, so the `h1` at the top is the wrong place for focus: the next
 * Tab would scroll the page back up. When a link sent the reader away from a history
 * entry, this remembers it by its `href` and its position among the links with that
 * `href`, keyed by the history entry's id. A Back or Forward to that entry
 * focuses the same link again, without scrolling. A persistent section row still wins.
 * When the link is not there (it sat in a menu that is now closed, the tab was
 * reloaded in between, or the page renders it later), focus goes to the `h1` as after
 * any other navigation. The link is focusable already, so it takes no `tabindex` and
 * keeps its focus ring, which shows the reader where they are.
 *
 * Every routed page renders its `h1` on its first render. A page that loads its data
 * in the component puts an `h1` in its loading state (`claims/claim-offer.ts`,
 * `vendor/vendor-invite-page.ts`); this service does not wait for a late heading.
 *
 * A link to the page already showing ends in `NavigationSkipped`. Then focus moves
 * only if it was lost, as it is when the Browse menu or the mobile menu closes
 * around the link. A press on a control that stays on screen keeps its focus.
 *
 * The heading takes `tabindex="-1"` only while it holds focus, and
 * `data-route-focus` so `styles.css` draws no ring on it (the skip link's `<main>`
 * draws none either). Both go when focus next lands on another element, not on a
 * window or tab blur. Nothing is server-rendered, so
 * the cached HTML is unchanged.
 *
 * Browser-only and started once from the root component. The menus call
 * `focusPage()` for the one close that is not a navigation: the mobile menu closing
 * because the window grew to `lg` (`layout/nav-menu.ts`).
 */
import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { Injectable, Injector, PLATFORM_ID, afterNextRender, inject } from '@angular/core';
import { NavigationEnd, NavigationSkipped, NavigationStart, Router } from '@angular/router';

/** The marker that keeps the ring off a heading that only holds focus for this. */
export const ROUTE_FOCUS_ATTR = 'data-route-focus';

/**
 * Marks a persistent section row (a `<nav>` that stays on screen, under a heading that
 * does not change, across the navigations its links make). Focus on a link inside it
 * stays there after the navigation.
 */
export const ROUTE_FOCUS_KEEP_ATTR = 'data-route-focus-keep';

/**
 * Whether an element is rendered and visible. `checkVisibility({ visibilityProperty: true })`
 * where the browser has it (Chrome 121, Firefox 122, Safari 17.4 for the option; an older
 * engine that has the method ignores the option and still checks `display`). It is false
 * for an element under `display: none`, `content-visibility: hidden` or `visibility:
 * hidden`. A browser with no `checkVisibility` at all counts only a `[hidden]` ancestor.
 */
export function isRendered(element: Element): boolean {
  if (element.closest('[hidden]')) return false;
  return typeof element.checkVisibility === 'function'
    ? element.checkVisibility({ visibilityProperty: true })
    : true;
}

/**
 * Focus is nowhere a reader can act from: on `<body>`, on nothing, on an element no longer
 * in the document, or on one that is hidden. The one test for "focus was lost", shared by
 * `RouteFocus` and the mobile menu (`layout/nav-menu.ts`).
 */
export function focusIsLost(doc: Document): boolean {
  const active = doc.activeElement;
  return !active || active === doc.body || !active.isConnected || !isRendered(active);
}

/** How many history entries keep a remembered link. Oldest out first. */
export const ROUTE_FOCUS_HISTORY_LIMIT = 50;

/**
 * Where a link was, in a form that survives the page being rendered again: its `href`
 * attribute and its position among the links with that same `href`.
 */
interface LinkLocator {
  readonly href: string;
  readonly index: number;
}

function linksWithHref(doc: Document, href: string): HTMLAnchorElement[] {
  return [...doc.querySelectorAll<HTMLAnchorElement>('a[href]')].filter(
    (link) => link.getAttribute('href') === href,
  );
}

/** The path of a router URL: no query, no fragment. */
function pathOf(url: string): string {
  return url.split(/[?#]/, 1)[0] ?? url;
}

@Injectable({ providedIn: 'root' })
export class RouteFocus {
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private started = false;
  /** The link that sent the reader away from each history entry, by entry id. */
  private readonly pressed = new Map<number, LinkLocator>();

  /** Watch navigations. Idempotent and a no-op on the server. */
  start(): void {
    if (this.started || !this.isBrowser) return;
    this.started = true;
    let lastPath: string | null = null;
    let trigger: Element | null = null;
    // History entry ids, as `HistoryTraversal` (`shared/paginated-index/
    // listing-history-store.ts`) reads them. Kept here rather than injected, so this
    // eager service does not pull that module into the initial bundle. The entry on
    // screen carries the id of its last `NavigationEnd`. A Back or Forward to it carries
    // that id in `restoredState.navigationId`, then the router rewrites the entry with
    // the traversal's own id.
    let onScreen: number | null = null;
    let startId = 0;
    let restoredId: number | null = null;
    this.router.events.subscribe((event) => {
      if (event instanceof NavigationStart) {
        trigger = this.document.activeElement;
        this.rememberPressed(onScreen, trigger);
        startId = event.id;
        restoredId =
          event.navigationTrigger === 'popstate'
            ? (event.restoredState?.navigationId ?? null)
            : null;
      } else if (event instanceof NavigationEnd) {
        // On a Back or Forward that landed, the id the entry carried before the router
        // rewrote it: the key its link was remembered under. `null` on any other navigation.
        const retired = startId === event.id ? restoredId : null;
        onScreen = event.id;
        const restored = retired === null ? null : this.pressed.get(retired);
        if (retired !== null) this.pressed.delete(retired);
        const path = pathOf(event.urlAfterRedirects);
        const previous = lastPath;
        lastPath = path;
        if (previous === null || path === previous) return;
        const from = trigger;
        this.afterRender(() => {
          if (this.keepRowHoldsFocus()) return;
          if (restored && this.focusLink(restored)) return;
          if (this.pageTookFocus(from)) return;
          this.focusPage();
        });
      } else if (event instanceof NavigationSkipped) {
        this.afterRender(() => {
          if (this.focusIsLost()) this.focusPage();
        });
      }
    });
  }

  /**
   * Move focus to the page's first visible `h1` inside `<main id="main">`, or to
   * `<main>` itself. Never scrolls.
   */
  focusPage(): void {
    const main = this.document.getElementById('main');
    if (!main) return;
    const heading = [...main.querySelectorAll<HTMLElement>('h1')].find(isRendered);
    const target = heading ?? main;
    if (target !== main && !target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
      target.setAttribute(ROUTE_FOCUS_ATTR, '');
      // Clean up when focus lands somewhere else, not on `blur`: a heading also blurs
      // when the window or tab loses focus, and it must keep its `tabindex` then, so
      // the browser can give focus back to it on return.
      const doc = this.document;
      const onFocusIn = (event: FocusEvent) => {
        if (event.target === target) return;
        target.removeAttribute('tabindex');
        target.removeAttribute(ROUTE_FOCUS_ATTR);
        doc.removeEventListener('focusin', onFocusIn, true);
      };
      doc.addEventListener('focusin', onFocusIn, true);
    }
    target.focus({ preventScroll: true });
  }

  /**
   * Remember the focused link as the one that sent the reader away from history entry
   * `entryId`. Anything but a rendered `a[href]` is not remembered.
   */
  private rememberPressed(entryId: number | null, active: Element | null): void {
    if (entryId === null) return;
    this.pressed.delete(entryId);
    if (!(active instanceof HTMLAnchorElement) || !active.isConnected || !isRendered(active)) {
      return;
    }
    const href = active.getAttribute('href');
    if (href === null) return;
    const index = linksWithHref(this.document, href).indexOf(active);
    if (index < 0) return;
    this.pressed.set(entryId, { href, index });
    if (this.pressed.size > ROUTE_FOCUS_HISTORY_LIMIT) {
      // A Map iterates in insertion order, so the first key is the oldest.
      this.pressed.delete(this.pressed.keys().next().value!);
    }
  }

  /** Focus the remembered link if it is on the page and visible. Never scrolls. */
  private focusLink(locator: LinkLocator): boolean {
    const link = linksWithHref(this.document, locator.href)[locator.index];
    if (!link || !isRendered(link)) return false;
    link.focus({ preventScroll: true });
    return this.document.activeElement === link;
  }

  /**
   * Run once the navigation's view has rendered. The `read` phase runs after every
   * default-phase `afterNextRender` of the same render, so a page that focuses its own
   * element there has done so before this checks (`pageTookFocus`).
   */
  private afterRender(fn: () => void): void {
    afterNextRender({ read: fn }, { injector: this.injector });
  }

  private focusIsLost(): boolean {
    return focusIsLost(this.document);
  }

  /**
   * Focus is on an element inside a `data-route-focus-keep` row, still connected and
   * rendered: a persistent section row whose link the reader just pressed.
   */
  private keepRowHoldsFocus(): boolean {
    if (this.focusIsLost()) return false;
    return this.document.activeElement!.closest(`[${ROUTE_FOCUS_KEEP_ATTR}]`) !== null;
  }

  /**
   * The new page focused something itself: an element inside `<main>` or a
   * dialog that is not the link the visitor pressed.
   */
  private pageTookFocus(trigger: Element | null): boolean {
    if (this.focusIsLost()) return false;
    const active = this.document.activeElement!;
    if (active === trigger || active.matches('main#main')) return false;
    return active.closest('main#main, [role="dialog"], dialog, .cdk-overlay-container') !== null;
  }
}
