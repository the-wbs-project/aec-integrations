/**
 * Tests for `RouteFocus` (AECI-1855). Named `.component.spec.ts` so it runs under
 * `ng test`: it needs Angular DI and `afterNextRender`.
 *
 * The `Router` is a stub driven through a `Subject`. The page is real DOM: a
 * `<main id="main" tabindex="-1">` like the app shell's, with an `h1` inside.
 */
import { ApplicationRef, Injector, PLATFORM_ID, afterNextRender } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  type Event,
  NavigationEnd,
  NavigationSkipped,
  NavigationSkippedCode,
  NavigationStart,
  Router,
} from '@angular/router';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';

import { ROUTE_FOCUS_ATTR, RouteFocus } from './route-focus';

let navId = 0;

function add<K extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement,
  tag: K,
  id: string,
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.id = id;
  node.textContent = text;
  parent.appendChild(node);
  return node;
}

/** The shell: a header link, then `<main>` with an h1, a card link and a box. */
function buildPage(): void {
  document.body.replaceChildren();
  const header = add(document.body, 'header', 'header');
  add(header, 'a', 'header-link', 'Header link').setAttribute('href', '/a');
  const main = add(document.body, 'main', 'main');
  main.tabIndex = -1;
  add(main, 'h1', 'title', 'Page title');
  // A persistent section row, as the admin shell and the vendor portal render.
  const row = add(main, 'nav', 'section-row');
  row.setAttribute('data-route-focus-keep', '');
  add(row, 'a', 'row-link', 'Billing').setAttribute('href', '/vendor/acme/billing');
  // A dropdown panel in the row, as the admin row's Operations group renders.
  const panel = add(row, 'div', 'row-panel');
  add(panel, 'a', 'panel-link', 'Reviews').setAttribute('href', '/admin/reviews');
  add(main, 'a', 'in-page', 'A card').setAttribute('href', '/b');
  add(main, 'input', 'search');
}

function setup(platform: 'browser' | 'server' = 'browser') {
  const events = new Subject<Event>();
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: PLATFORM_ID, useValue: platform },
      { provide: Router, useValue: { events } },
    ],
  });
  const service = TestBed.inject(RouteFocus);
  const appRef = TestBed.inject(ApplicationRef);
  buildPage();

  const start = (url: string) => {
    navId++;
    events.next(new NavigationStart(navId, url));
  };
  const end = (url: string) => {
    events.next(new NavigationEnd(navId, url, url));
    appRef.tick();
  };
  const navigate = (url: string) => {
    start(url);
    end(url);
  };
  const skip = (url: string) => {
    start(url);
    events.next(
      new NavigationSkipped(navId, url, '', NavigationSkippedCode.IgnoredSameUrlNavigation),
    );
    appRef.tick();
  };
  /**
   * A Back or Forward to the history entry rendered by navigation `entryId`. The router
   * gives the traversal a new id and carries the entry's old one in `restoredState`.
   */
  const traverse = (url: string, entryId: number, beforeEnd?: () => void) => {
    navId++;
    events.next(new NavigationStart(navId, url, 'popstate', { navigationId: entryId }));
    beforeEnd?.();
    end(url);
  };
  /** The id of the navigation that rendered the page on screen. */
  const entry = () => navId;
  /** NavigationEnd with no render yet, so a test can queue the page's own hooks first. */
  const endBeforeRender = (url: string) => events.next(new NavigationEnd(navId, url, url));
  service.start();
  // The initial (hydration) navigation.
  navigate('/products');
  return { service, start, end, navigate, skip, traverse, entry, endBeforeRender, appRef };
}

const el = (id: string) => document.getElementById(id) as HTMLElement;

describe('RouteFocus (AECI-1855)', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('does nothing on the initial navigation', () => {
    setup();
    expect(document.activeElement).toBe(document.body);
  });

  it('moves focus to the page h1 after a navigation to another path', () => {
    const { navigate } = setup();
    navigate('/products/procore');
    expect(document.activeElement).toBe(el('title'));
    expect(el('title').getAttribute('tabindex')).toBe('-1');
    expect(el('title').hasAttribute(ROUTE_FOCUS_ATTR)).toBe(true);
  });

  it('takes the tabindex and the marker off the heading when focus lands elsewhere', () => {
    const { navigate } = setup();
    navigate('/products/procore');
    el('in-page').focus();
    expect(el('title').hasAttribute('tabindex')).toBe(false);
    expect(el('title').hasAttribute(ROUTE_FOCUS_ATTR)).toBe(false);
  });

  it('keeps them through a window or tab blur, so focus can come back to the heading', () => {
    const { navigate } = setup();
    navigate('/products/procore');
    const heading = el('title');
    // What the browser fires on the focused element when the window loses focus.
    heading.dispatchEvent(new FocusEvent('blur'));
    heading.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(heading.getAttribute('tabindex')).toBe('-1');
    expect(heading.hasAttribute(ROUTE_FOCUS_ATTR)).toBe(true);
    // The window comes back: focus returns to the heading, still focusable.
    heading.focus();
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute('tabindex')).toBe('-1');
  });

  it("runs after the page's own default-phase afterNextRender, so a page's focus wins", () => {
    const { start, endBeforeRender, appRef } = setup();
    const heading = el('title');
    let headingFocused = 0;
    const original = heading.focus.bind(heading);
    heading.focus = (o?: FocusOptions) => {
      headingFocused++;
      original(o);
    };
    el('header-link').focus();
    start('/search');
    endBeforeRender('/search');
    // The routed page queues its own focus after NavigationEnd, in the default phase.
    // RouteFocus queued first, in the read phase, so it must still run second.
    afterNextRender(() => el('search').focus(), { injector: TestBed.inject(Injector) });
    appRef.tick();
    expect(document.activeElement).toBe(el('search'));
    expect(headingFocused).toBe(0);
  });

  it('keeps focus on a link in a data-route-focus-keep row after it navigates', () => {
    const { start, end } = setup();
    el('row-link').focus();
    start('/vendor/acme/billing');
    end('/vendor/acme/billing');
    expect(document.activeElement).toBe(el('row-link'));
    expect(el('title').hasAttribute('tabindex')).toBe(false);
  });

  it('still moves focus to the h1 when the pressed row link is gone after the navigation', () => {
    const { start, end } = setup();
    el('row-link').focus();
    start('/vendor/acme/billing');
    el('row-link').remove(); // the new page renders the row without it
    end('/vendor/acme/billing');
    expect(document.activeElement).toBe(el('title'));
  });

  it('moves focus to the h1 when the pressed row link sits in a panel that is now [hidden]', () => {
    const { start, end } = setup();
    el('panel-link').focus();
    start('/admin/reviews');
    el('row-panel').hidden = true; // the dropdown closed as its link was pressed
    end('/admin/reviews');
    expect(document.activeElement).toBe(el('title'));
  });

  it('falls back to <main> when the page has no h1', () => {
    const { navigate } = setup();
    el('title').remove();
    navigate('/about');
    expect(document.activeElement).toBe(el('main'));
  });

  it('moves focus off a header link that stays on screen', () => {
    const { start, end } = setup();
    el('header-link').focus();
    start('/about');
    end('/about');
    expect(document.activeElement).toBe(el('title'));
  });

  it('moves focus off the pressed link when the page reuses it', () => {
    const { start, end } = setup();
    el('in-page').focus();
    start('/products/other');
    end('/products/other');
    expect(document.activeElement).toBe(el('title'));
  });

  it('leaves focus the new page set itself inside <main>', () => {
    const { start, end } = setup();
    el('header-link').focus();
    start('/search');
    el('search').focus(); // the page focused its own box during render
    end('/search');
    expect(document.activeElement).toBe(el('search'));
  });

  it('leaves focus alone when only the query or the fragment changed', () => {
    const { start, end } = setup();
    el('search').focus();
    start('/products?sort=name');
    end('/products?sort=name');
    expect(document.activeElement).toBe(el('search'));
    start('/products?sort=name#top');
    end('/products?sort=name#top');
    expect(document.activeElement).toBe(el('search'));
  });

  it('on a skipped navigation moves focus only when it was lost', () => {
    const { skip } = setup();
    el('search').focus();
    skip('/products');
    expect(document.activeElement).toBe(el('search'));

    el('search').blur();
    skip('/products');
    expect(document.activeElement).toBe(el('title'));
  });

  it('focusPage() never scrolls', () => {
    const { service } = setup();
    let options: FocusOptions | undefined;
    const heading = el('title');
    const original = heading.focus.bind(heading);
    heading.focus = (o?: FocusOptions) => {
      options = o;
      original(o);
    };
    service.focusPage();
    expect(options).toEqual({ preventScroll: true });
  });

  describe('Back and Forward (AECI-2009)', () => {
    /** Leave /products by pressing `link`, landing on /products/procore. */
    function pressAndLeave(h: ReturnType<typeof setup>, link: HTMLElement): number {
      const listing = h.entry();
      link.focus();
      h.start('/products/procore');
      h.end('/products/procore');
      return listing;
    }

    /** The listing renders again on return: same markup, new elements. */
    function rerender(): void {
      buildPage();
    }

    it('returns focus to the link that was pressed, rebuilt, without scrolling', () => {
      const h = setup();
      const listing = pressAndLeave(h, el('in-page'));
      expect(document.activeElement).toBe(el('title'));

      let options: FocusOptions | undefined;
      h.traverse('/products', listing, () => {
        rerender();
        const link = el('in-page');
        const original = link.focus.bind(link);
        link.focus = (o?: FocusOptions) => {
          options = o;
          original(o);
        };
      });
      expect(document.activeElement).toBe(el('in-page'));
      expect(options).toEqual({ preventScroll: true });
      expect(el('in-page').hasAttribute('tabindex')).toBe(false);
      expect(el('in-page').hasAttribute(ROUTE_FOCUS_ATTR)).toBe(false);
    });

    it('picks the pressed one of two links with the same href', () => {
      const h = setup();
      const second = add(el('main'), 'a', 'in-page-2', 'Same card, second link');
      second.setAttribute('href', '/b');
      const listing = pressAndLeave(h, second);
      h.traverse('/products', listing, () => {
        rerender();
        add(el('main'), 'a', 'in-page-2', 'Same card, second link').setAttribute('href', '/b');
      });
      expect(document.activeElement).toBe(el('in-page-2'));
    });

    it('falls back to the h1 when the link is now hidden', () => {
      const h = setup();
      const listing = pressAndLeave(h, el('panel-link'));
      h.traverse('/admin', listing, () => {
        rerender();
        el('row-panel').hidden = true;
      });
      expect(document.activeElement).toBe(el('title'));
    });

    it('falls back to the h1 when no link was remembered for the entry (a reload)', () => {
      const h = setup();
      h.navigate('/products/procore');
      h.traverse('/products', 999, rerender);
      expect(document.activeElement).toBe(el('title'));
    });

    it('a forward navigation to a page seen before still focuses the h1', () => {
      const h = setup();
      pressAndLeave(h, el('in-page'));
      rerender();
      el('header-link').focus();
      h.start('/products');
      h.end('/products');
      expect(document.activeElement).toBe(el('title'));
    });

    it('Forward returns focus to the link that left the later page', () => {
      const h = setup();
      const listing = pressAndLeave(h, el('in-page'));
      const detail = h.entry();
      // On the detail page the reader presses Back from its breadcrumb-like link.
      el('header-link').focus();
      h.traverse('/products', listing, rerender);
      expect(document.activeElement).toBe(el('in-page'));
      // Forward carries the detail entry's id; the header link was focused on leaving it.
      h.traverse('/products/procore', detail, rerender);
      expect(document.activeElement).toBe(el('header-link'));
    });

    it('a data-route-focus-keep row still keeps focus on Back', () => {
      const h = setup();
      const listing = pressAndLeave(h, el('in-page'));
      h.traverse('/vendor/acme/billing', listing, () => {
        rerender();
        el('row-link').focus();
      });
      expect(document.activeElement).toBe(el('row-link'));
    });
  });

  it('is a no-op on the server', () => {
    const { navigate } = setup('server');
    navigate('/products/procore');
    expect(document.activeElement).toBe(document.body);
  });
});
