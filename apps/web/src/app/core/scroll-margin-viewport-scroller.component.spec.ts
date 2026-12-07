/**
 * Tests for `ScrollMarginViewportScroller`. Named `.component.spec.ts` so it runs
 * under `ng test` — the provider factory needs Angular DI (`DOCUMENT`,
 * `PLATFORM_ID`).
 *
 * The scroller itself is a plain class, so most cases construct it directly over
 * a stub `Document` + `Window`. Real layout is not available under `ng test`, so
 * `getBoundingClientRect` and `getComputedStyle` are stubbed with the numbers the
 * real page produces: `/products/procore` measured `#reviews` at
 * `rect.top = 1381`, `scroll-margin-top: 80px`, and Angular's stock scroller
 * scrolled to `1381` where the browser had correctly landed on `1301`.
 */
import { DOCUMENT, ViewportScroller } from '@angular/common';
import { PLATFORM_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';

import {
  NoopViewportScroller,
  ScrollMarginViewportScroller,
  provideScrollMarginViewportScroller,
} from './scroll-margin-viewport-scroller';

interface Stub {
  scroller: ScrollMarginViewportScroller;
  scrollTo: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  el: HTMLElement | null;
  /**
   * Fires a `popstate`. With no `state` it is the one the browser sends after a
   * native fragment jump. With the router's state it is a Back or Forward.
   */
  popstate: (hash: string, state?: unknown) => void;
  /** Moves the page to `y` without an event, as a native jump does before its `scroll` event. */
  jumpTo: (y: number) => void;
  /** Fires a `scroll` event at the current position. */
  scrolled: () => void;
  /** Fires a click, which reaches `window` before the link's default action. */
  click: () => void;
  /** Runs the next animation frame's callbacks. */
  frame: () => void;
}

/**
 * Build a scroller over a fake document holding a single anchor target.
 * `rectTop` is the target's viewport-relative top, `scrollY` the current page
 * offset, `scrollMarginTop` its computed CSS clearance.
 */
function stub(opts: {
  id?: string | null;
  rectTop?: number;
  rectLeft?: number;
  scrollX?: number;
  scrollY?: number;
  scrollMarginTop?: string;
  scrollMarginLeft?: string;
}): Stub {
  const {
    id = 'reviews',
    rectTop = 1381,
    rectLeft = 32,
    scrollX = 0,
    scrollY = 0,
    scrollMarginTop = '80px',
    scrollMarginLeft = '0px',
  } = opts;

  const scrollTo = vi.fn();
  const focus = vi.fn();
  const el = id
    ? ({
        focus,
        getBoundingClientRect: () => ({ top: rectTop, left: rectLeft }),
      } as unknown as HTMLElement)
    : null;

  const document = {
    getElementById: (target: string) => (target === id ? el : null),
    getElementsByName: () => ({ item: () => null }),
  } as unknown as Document;

  const location = { hash: '' };
  const frames: (() => void)[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const fire = (type: string, event: unknown = {}) => listeners.get(type)?.(event);
  const window = {
    scrollX,
    scrollY,
    scrollTo,
    location,
    getComputedStyle: () => ({ scrollMarginTop, scrollMarginLeft }),
    history: {} as History,
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, listener);
    },
  } as unknown as { scrollY: number } & Window;

  return {
    scroller: new ScrollMarginViewportScroller(document, window),
    scrollTo,
    focus,
    el,
    popstate: (hash, state = null) => {
      location.hash = hash;
      fire('popstate', { state });
    },
    jumpTo: (y) => (window.scrollY = y),
    scrolled: () => fire('scroll'),
    click: () => fire('click'),
    frame: () => frames.splice(0).forEach((callback) => callback()),
  };
}

describe('ScrollMarginViewportScroller', () => {
  it('subtracts the target scroll-margin-top so the heading clears the sticky nav', () => {
    // Angular's stock scroller would scroll to 1381 and park #reviews flush with
    // the viewport top, under the ~50px sticky section-nav.
    const { scroller, scrollTo } = stub({ rectTop: 1381, scrollY: 0, scrollMarginTop: '80px' });

    scroller.scrollToAnchor('reviews');

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1301 }));
  });

  it('adds the current scroll offset, so the target position is absolute', () => {
    const { scroller, scrollTo } = stub({ rectTop: 200, scrollY: 1000, scrollMarginTop: '80px' });

    scroller.scrollToAnchor('reviews');

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1120 }));
  });

  it('matches Angular stock behavior when the target has no scroll-margin', () => {
    // The `#main` skip-link target: no clearance declared, so nothing changes.
    const { scroller, scrollTo } = stub({ rectTop: 640, scrollY: 0, scrollMarginTop: '0px' });

    scroller.scrollToAnchor('reviews');

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 640 }));
  });

  it('treats a non-numeric computed margin as zero', () => {
    const { scroller, scrollTo } = stub({ rectTop: 640, scrollMarginTop: 'auto' });

    scroller.scrollToAnchor('reviews');

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 640 }));
  });

  it('adds any configured setOffset on TOP of the scroll-margin', () => {
    const { scroller, scrollTo } = stub({ rectTop: 1381, scrollMarginTop: '80px' });
    scroller.setOffset([0, 20]);

    scroller.scrollToAnchor('reviews');

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1281 }));
  });

  it('accepts a function form of setOffset, evaluated at scroll time', () => {
    const { scroller, scrollTo } = stub({ rectTop: 1381, scrollMarginTop: '80px' });
    let dynamic = 0;
    scroller.setOffset(() => [0, dynamic]);

    dynamic = 30;
    scroller.scrollToAnchor('reviews');

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1271 }));
  });

  it('honors the horizontal axis the same way', () => {
    const { scroller, scrollTo } = stub({ rectLeft: 300, scrollX: 50, scrollMarginLeft: '16px' });

    scroller.scrollToAnchor('reviews');

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 334 }));
  });

  it('forwards the caller scroll options', () => {
    const { scroller, scrollTo } = stub({});

    scroller.scrollToAnchor('reviews', { behavior: 'instant' as ScrollBehavior });

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }));
  });

  it('focuses the target without scrolling again', () => {
    const { scroller, focus } = stub({});

    scroller.scrollToAnchor('reviews');

    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('does nothing when the fragment matches no element', () => {
    const { scroller, scrollTo } = stub({ id: null });

    scroller.scrollToAnchor('missing');

    expect(scrollTo).not.toHaveBeenCalled();
  });

  describe('after a native fragment jump', () => {
    it('leaves the scroll to the browser but still focuses the target', () => {
      // Interrupting the browser's smooth scroll desyncs Safari's painted and
      // hit-tested positions, so the router's follow-up must not scroll.
      const { scroller, scrollTo, focus, popstate } = stub({});

      popstate('#reviews');
      scroller.scrollToAnchor('reviews');

      expect(scrollTo).not.toHaveBeenCalled();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    });

    it('leaves the scroll to the browser on a re-click of the current fragment', () => {
      // The URL does not change, so no `hashchange` fires, but the browser scrolls
      // and `popstate` still sends the router after it.
      const { scroller, scrollTo, popstate } = stub({});

      popstate('#reviews');
      scroller.scrollToAnchor('reviews');
      popstate('#reviews');
      scroller.scrollToAnchor('reviews');

      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('stands down once per popstate', () => {
      const { scroller, scrollTo, popstate } = stub({});

      popstate('#reviews');
      scroller.scrollToAnchor('reviews');
      scroller.scrollToAnchor('reviews');

      expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    it('still scrolls to a different fragment', () => {
      const { scroller, scrollTo, popstate } = stub({});

      popstate('#about');
      scroller.scrollToAnchor('reviews');

      expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    it('matches a percent-encoded fragment against the decoded target', () => {
      const { scroller, scrollTo, popstate } = stub({ id: 'a b' });

      popstate('#a%20b');
      scroller.scrollToAnchor('a b');

      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('still scrolls once the popstate is stale', () => {
      vi.useFakeTimers();
      try {
        const { scroller, scrollTo, popstate } = stub({});

        popstate('#reviews');
        vi.advanceTimersByTime(1000);
        scroller.scrollToAnchor('reviews');

        expect(scrollTo).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // AECI-1849: the router saves the position for Back at the NavigationStart of the
  // jump's own popstate navigation. An instant jump has already moved the page then.
  describe('the position saved for Back across a native fragment jump', () => {
    /** The router's NavigationStart: a task after the popstate. */
    const navigationStart = async (scroller: ScrollMarginViewportScroller) => {
      await Promise.resolve();
      return scroller.getScrollPosition();
    };

    it('is where the reader was before an instant jump, not the section', async () => {
      const { scroller, popstate, jumpTo } = stub({ scrollY: 0 });

      jumpTo(601);
      popstate('#integrations');

      expect(await navigationStart(scroller)).toEqual([0, 0]);
    });

    it('is the position at the click, when the reader moved since the last scroll event', async () => {
      const { scroller, popstate, jumpTo, click } = stub({ scrollY: 0 });

      jumpTo(240);
      click();
      jumpTo(601);
      popstate('#integrations');

      expect(await navigationStart(scroller)).toEqual([0, 240]);
    });

    it('follows the reader through scroll events before the jump', async () => {
      const { scroller, popstate, jumpTo, scrolled } = stub({ scrollY: 0 });

      jumpTo(120);
      scrolled();
      jumpTo(601);
      popstate('#integrations');

      expect(await navigationStart(scroller)).toEqual([0, 120]);
    });

    it('holds until the router scrolls for the jump, then is live again', async () => {
      // RouterScroller and PreStableScrollReset both read it at NavigationStart.
      const { scroller, popstate, jumpTo } = stub({ scrollY: 0 });

      jumpTo(601);
      popstate('#integrations');
      await Promise.resolve();

      expect(scroller.getScrollPosition()).toEqual([0, 0]);
      expect(scroller.getScrollPosition()).toEqual([0, 0]);
      await Promise.resolve();
      expect(scroller.getScrollPosition()).toEqual([0, 0]);
      scroller.scrollToAnchor('integrations');
      expect(scroller.getScrollPosition()).toEqual([0, 601]);
    });

    it('is saved again by Back pressed before the jump navigation ended', async () => {
      // Back cancels the jump's navigation, so the router saves for the same entry.
      const { scroller, popstate, jumpTo } = stub({ scrollY: 0 });

      jumpTo(601);
      popstate('#integrations');
      expect(await navigationStart(scroller)).toEqual([0, 0]);

      jumpTo(7);
      popstate('', { navigationId: 1 });
      expect(await navigationStart(scroller)).toEqual([0, 0]);
      await Promise.resolve();
      expect(scroller.getScrollPosition()).toEqual([0, 7]);
    });

    it('is where the router scrolls when it skips that Back as the same URL', async () => {
      // No NavigationStart for Back: the router only scrolls to the top.
      const { scroller, popstate, jumpTo, scrollTo } = stub({ scrollY: 300 });

      jumpTo(601);
      popstate('#integrations');
      expect(await navigationStart(scroller)).toEqual([0, 300]);

      jumpTo(310);
      popstate('', { navigationId: 1 });
      scroller.scrollToPosition([0, 0]);

      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 0, top: 300 }));
      scroller.scrollToPosition([0, 0]);
      expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ left: 0, top: 0 }));
    });

    it('is restored again over two frames when Back comes soon after a jump', async () => {
      // A cancelled glide's last compositor frame can land after the restore.
      const { scroller, popstate, jumpTo, scrollTo, frame } = stub({ scrollY: 0 });

      jumpTo(601);
      popstate('#integrations');
      await navigationStart(scroller);
      popstate('', { navigationId: 1 });
      await navigationStart(scroller);

      scroller.scrollToPosition([0, 0]);
      frame();
      frame();
      frame();

      expect(scrollTo).toHaveBeenCalledTimes(3);
      expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ left: 0, top: 0 }));
      scroller.scrollToPosition([0, 50]);
      frame();
      expect(scrollTo).toHaveBeenCalledTimes(4);
    });

    it('is the live position on Back or Forward, which carry the router state', async () => {
      // Forward must later restore the section, so Back saves where the page is.
      const { scroller, popstate, jumpTo } = stub({ scrollY: 601 });

      jumpTo(0);
      popstate('', { navigationId: 1 });
      expect(await navigationStart(scroller)).toEqual([0, 0]);

      jumpTo(601);
      popstate('#integrations', { navigationId: 2 });
      expect(await navigationStart(scroller)).toEqual([0, 601]);
    });

    it('is the live position when the popstate has no fragment', async () => {
      const { scroller, popstate, jumpTo } = stub({ scrollY: 0 });

      jumpTo(300);
      popstate('');

      expect(await navigationStart(scroller)).toEqual([0, 300]);
    });

    it('is the live position once the jump is stale', () => {
      vi.useFakeTimers();
      try {
        const { scroller, popstate, jumpTo } = stub({ scrollY: 0 });

        jumpTo(601);
        popstate('#integrations');
        vi.advanceTimersByTime(1000);

        expect(scroller.getScrollPosition()).toEqual([0, 601]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('scrollToPosition is unaffected by scroll-margin or offset', () => {
    // Back/Forward restoration must land on the exact stored pixel — the offset
    // is an anchor-only concern, exactly as in Angular's own scroller.
    const { scroller, scrollTo } = stub({});
    scroller.setOffset([0, 80]);

    scroller.scrollToPosition([0, 950]);

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 0, top: 950 }));
  });

  it('swallows a rejected history.scrollRestoration write', () => {
    const scrollTo = vi.fn();
    const window = {
      scrollX: 0,
      scrollY: 0,
      scrollTo,
      getComputedStyle: () => ({ scrollMarginTop: '0px', scrollMarginLeft: '0px' }),
      addEventListener: vi.fn(),
      history: {
        set scrollRestoration(_: string) {
          throw new Error('sandboxed');
        },
      },
    } as unknown as Window;
    const scroller = new ScrollMarginViewportScroller({} as Document, window);

    expect(() => scroller.setHistoryScrollRestoration('manual')).not.toThrow();
  });
});

describe('provideScrollMarginViewportScroller', () => {
  it('installs the scroll-margin-aware scroller in the browser', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: PLATFORM_ID, useValue: 'browser' },
        provideScrollMarginViewportScroller(),
      ],
    });

    expect(TestBed.inject(ViewportScroller)).toBeInstanceOf(ScrollMarginViewportScroller);
  });

  it('falls back to a no-op on the server', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: PLATFORM_ID, useValue: 'server' },
        { provide: DOCUMENT, useValue: { defaultView: null } as unknown as Document },
        provideScrollMarginViewportScroller(),
      ],
    });

    expect(TestBed.inject(ViewportScroller)).toBeInstanceOf(NoopViewportScroller);
  });
});
