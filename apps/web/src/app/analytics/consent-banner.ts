import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { filter } from 'rxjs';

import { ConsentService } from './consent';
import { AecButton } from '../shared/button/button';

/** The longest the banner waits for the web fonts before it opens anyway (AECI-2521). */
export const BANNER_FONT_WAIT_MS = 3000;

/**
 * Resolves once the document's pending web fonts have loaded or failed, or after
 * `capMs`, whichever is first. Resolves at once where the Font Loading API is missing.
 */
export function fontsSettled(doc: Document, capMs: number): Promise<void> {
  const ready = doc.fonts?.ready;
  if (!ready) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, capMs);
    void ready.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

/**
 * AECI-1819 (WCAG 2.4.11): scrolls the window just far enough that `target` ends above
 * the banner, with the same 0.5rem gap as the `scroll-margin-bottom` rule in
 * `index.html`, and moves nothing when it is already clear. The CSS rule alone missed
 * two cases. Chrome applies the margin only when focus makes it scroll, so a control
 * already inside the viewport but under the banner stayed there. And a field could be
 * pushed down after it took focus, when the field Tab just left showed its error above
 * it. Only the window scrolls: `scrollIntoView` would also move a horizontal scroller,
 * which jumped the portal tab row under the pointer (AECI-1809). It never scrolls the
 * control's top above its own `scroll-margin-top`, the sticky bar's clearance, and leaves
 * alone a region too tall to fit, such as `<main>` after the skip link. Skips the banner itself, a modal and the CDK overlay
 * container, the same set the CSS rule leaves out: scrolling from inside the open mobile
 * menu moved the locked page behind it (AECI-1818).
 */
export function keepClearOfBanner(target: EventTarget | null, doc: Document): void {
  const view = doc.defaultView;
  if (!view || !(target instanceof HTMLElement) || doc.activeElement !== target) return;
  if (target.closest('aec-consent-banner, [aria-modal="true"], .cdk-overlay-container')) return;
  const root = doc.documentElement;
  const reserve = parseFloat(root.style.getPropertyValue('--aec-consent-reserve')) || 0;
  if (reserve <= 0) return;
  const gap = parseFloat(view.getComputedStyle(root).fontSize) / 2 || 8;
  const clear = view.innerHeight - reserve - gap;
  const box = target.getBoundingClientRect();
  // A region taller than the clear space, such as <main> after the skip link, cannot fit.
  if (box.bottom <= clear || box.bottom - box.top > clear) return;
  // Keep the top below a sticky bar too: the element's own `scroll-margin-top` holds it.
  const top = box.top - (parseFloat(view.getComputedStyle(target).scrollMarginTop) || 0);
  const by = Math.min(box.bottom - clear, top);
  if (by > 0) view.scrollBy({ top: by, behavior: 'instant' });
}

/**
 * Analytics consent banner (AECI-239 / Phase 7.4).
 *
 * AECi is opt-in: PostHog never loads until the visitor accepts here. The banner
 * is **edge-cache neutral** — it renders nothing during SSR (`show` defaults
 * `false`) and only reveals itself post-hydration when `ConsentService.state()`
 * is `'unknown'`, mirroring the `ReviewCta` reconciliation pattern. A decision
 * (or Do-Not-Track) hides it for good; the choice lives in `localStorage`, so it
 * never reaches the Worker and can't poison the URL-keyed cache (§9.1a).
 *
 * Rendered once in the app shell (`app.ts`). Non-modal (it doesn't trap focus);
 * keyboard-reachable; all copy is `$localize`-wrapped; light-theme tokens only.
 *
 * Layout (AECI-1359): the fixed full-width wrapper is `pointer-events-none` and
 * only the visible card takes clicks, so the gutters beside the card never
 * swallow a click on the page underneath. While the banner shows, an in-flow
 * spacer right after the footer is sized to the banner's measured height, so the
 * footer's bottom row can scroll clear of it. The spacer lives in `app.ts`, keyed
 * with the footer so both are re-created on each navigation (AECI-2503), and
 * reads the height from `--aec-consent-reserve` on <html>. No global scroll offset is involved. The same height also becomes a
 * `scroll-margin-bottom` on every focusable element (AECI-1818, WCAG 2.4.11), so
 * a Tab never leaves the focused control hidden under the banner.
 *
 * Held off `/auth/terms` (AECI-1637, legal agent 2026-11-20): that page has one decision and
 * one "Accept", the Terms tick box, so a second "Accept" for cookies could be taken for it.
 * Only the banner is held: an undecided visitor stays undecided there, so product
 * analytics stays off (no choice means no Tier 3), Do-Not-Track and GPC work as anywhere
 * else, and the banner comes back on the next page.
 *
 * Critical CSS (AECI-2005): the server inlines only the rules that match an element in
 * the server HTML (Beasties, `ANGULAR_STYLE_GUIDE.md` §20b). This banner is never in that
 * HTML, so `src/index.html` carries a hidden copy of its element tree with the same
 * classes. That keeps the banner's rules in the inlined subset, so it paints styled even
 * if hydration beats the full stylesheet. Change a class here and change it there too:
 * `src/consent-banner-critical-css.guard.spec.ts` fails until they match. The copy lives
 * in `index.html`, not in this template, because it then adds nothing to the JS bundle.
 */
/** Routes that hold the banner off. Path only, query and fragment ignored. */
export function bannerHeldOn(url: string): boolean {
  return /^\/auth\/terms(?:[/?#]|$)/.test(url);
}

@Component({
  selector: 'aec-consent-banner',
  imports: [AecButton, RouterLink],
  template: `
    @if (visible()) {
      <div
        #region
        class="pointer-events-none fixed inset-x-0 bottom-0 z-50 p-4"
        role="region"
        aria-label="Analytics consent"
        i18n-aria-label="@@analytics.consent.regionLabel"
      >
        <div
          class="aec-popover pointer-events-auto mx-auto flex max-w-3xl flex-col gap-4 p-5
            sm:flex-row sm:items-center sm:justify-between"
        >
          <p class="text-t-14 leading-6 text-(--text-secondary)">
            <span i18n="@@analytics.consent.message"
              >We use privacy-friendly product analytics to understand how the directory is used and
              make it better. No ads, and we never sell your data.</span
            >&ngsp;<a
              routerLink="/legal/privacy"
              class="text-(--accent-primary) underline underline-offset-2
                hover:text-(--accent-primary-hover)"
              i18n="@@analytics.consent.privacyLink"
              >Read our Privacy Policy</a
            >
          </p>
          <div class="flex shrink-0 gap-3">
            <button
              aecButton
              variant="secondary"
              id="consent-decline"
              type="button"
              (click)="decline()"
              i18n="@@analytics.consent.decline"
            >
              Decline
            </button>
            <button
              aecButton
              id="consent-accept"
              type="button"
              (click)="accept()"
              i18n="@@analytics.consent.accept"
            >
              Accept
            </button>
          </div>
        </div>
      </div>
    }
  `,
})
export class ConsentBanner {
  private readonly consent = inject(ConsentService);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);

  private readonly router = inject(Router);

  /** SSR-neutral: hidden until reconciled in the browser. */
  protected readonly show = signal(false);

  /** The current URL, for the routes that hold the banner off. */
  private readonly url = signal(this.router.url);

  /** Shown when undecided, except on a route that holds it off. */
  protected readonly visible = computed(() => this.show() && !bannerHeldOn(this.url()));

  /**
   * Height (px) of the fixed region while visible. Published on <html> as
   * `--aec-consent-reserve`; the in-flow spacer below the footer reads it there.
   * The spacer lives in `app.ts`, keyed with the footer (AECI-2503).
   */
  protected readonly reserve = signal(0);

  private readonly region = viewChild<ElementRef<HTMLElement>>('region');

  constructor() {
    // WCAG 2.4.11 (AECI-1818): while the banner shows, publish its height on <html> so the
    // unlayered `html[data-consent-reserve]` rule in styles.css gives every focusable
    // element a matching `scroll-margin-bottom`. A control reached by Tab then scrolls
    // clear of the banner instead of landing under it. Removed when the banner goes.
    const root = this.document.documentElement;
    effect(() => {
      const height = this.visible() ? this.reserve() : 0;
      if (height > 0) {
        root.setAttribute('data-consent-reserve', '');
        root.style.setProperty('--aec-consent-reserve', `${height}px`);
      } else {
        root.removeAttribute('data-consent-reserve');
        root.style.removeProperty('--aec-consent-reserve');
      }
    });
    this.destroyRef.onDestroy(() => {
      root.removeAttribute('data-consent-reserve');
      root.style.removeProperty('--aec-consent-reserve');
    });

    // Track the fixed region's rendered height (it changes at the sm breakpoint
    // and with text wrapping). The region only exists in the browser, after
    // reconciliation, so ResizeObserver is never touched during SSR.
    let observer: ResizeObserver | undefined;
    this.destroyRef.onDestroy(() => observer?.disconnect());
    effect(() => {
      const el = this.region()?.nativeElement;
      observer?.disconnect();
      observer = undefined;
      if (!el || typeof ResizeObserver === 'undefined') {
        this.reserve.set(0);
        return;
      }
      observer = new ResizeObserver(() => this.reserve.set(el.offsetHeight));
      observer.observe(el);
      this.reserve.set(el.offsetHeight);
    });

    // AECI-1819: the margin above is not enough on its own. See `keepClearOfBanner`.
    // Run once on focus, then again after the render the focus change set off, which is
    // when a blurred field's error message appears and can push the new field down.
    const onFocusIn = (event: FocusEvent): void => {
      if (!this.visible()) return;
      keepClearOfBanner(event.target, this.document);
      const focusedAt = performance.now();
      afterNextRender(
        () => {
          // A late render must not pull the page back to a field the visitor scrolled away from.
          if (performance.now() - focusedAt < 1000) keepClearOfBanner(event.target, this.document);
        },
        { injector: this.injector },
      );
    };
    afterNextRender(() => {
      this.document.addEventListener('focusin', onFocusIn);
      this.destroyRef.onDestroy(() => this.document.removeEventListener('focusin', onFocusIn));
    });

    const sub = this.router.events
      .pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd))
      .subscribe((e) => this.url.set(e.urlAfterRedirects));
    this.destroyRef.onDestroy(() => sub.unsubscribe());

    // Browser-only (afterNextRender never runs during SSR), so reading consent
    // state here can't bake a visitor-specific banner into the cached HTML.
    //
    // AECI-2521: the banner waits for the web fonts. Shown in the fallback face, its text
    // re-wrapped when Atkinson Hyperlegible Next arrived: at 320px "Read our Privacy
    // Policy" jumped 36px sideways to the start of its line. Opened once the fonts are in,
    // it draws its final lines from the first frame. The wait is capped, so a font that
    // never arrives cannot hold the banner back for long. Analytics is opt-in, so a later
    // banner only means analytics stays off a little longer.
    afterNextRender(() => {
      if (this.consent.state() !== 'unknown') return;
      void fontsSettled(this.document, BANNER_FONT_WAIT_MS).then(() =>
        this.show.set(this.consent.state() === 'unknown'),
      );
    });
  }

  protected accept(): void {
    this.consent.grant();
    this.show.set(false);
  }

  protected decline(): void {
    this.consent.deny();
    this.show.set(false);
  }
}
