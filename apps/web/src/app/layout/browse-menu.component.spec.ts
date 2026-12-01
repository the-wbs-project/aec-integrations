import { Component, signal } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TaxonomyTermWithCount } from '@aeci/shared';

import { type BrowseMenuModel, EMPTY_BROWSE_MENU } from '../core/taxonomy/browse-menu-model';
import { TaxonomyNavStore } from '../core/taxonomy/taxonomy-nav.store';

import { BROWSE_PANEL_ID, BrowseMenu, isBrowseSection } from './browse-menu';

function term(slug: string, name: string, count: number): TaxonomyTermWithCount {
  return { id: slug, slug, name, description: null, display_order: 0, product_count: count };
}

const MENU: BrowseMenuModel = {
  totalProducts: 486,
  keyCategories: [term('ai', 'AI', 69), term('project-management', 'Project Management', 1)],
  categories: [term('field', 'Field Management', 54)],
  phases: [term('design', 'Design', 40)],
  audiences: [term('owners', 'Owners', 30)],
  trades: [term('hvac', 'HVAC', 12)],
};

@Component({ template: '' })
class BlankPage {}

@Component({
  imports: [BrowseMenu],
  template: `<aec-browse-menu /><button type="button" id="outside">Outside</button>`,
})
class Host {}

async function render(menu: BrowseMenuModel = MENU) {
  TestBed.configureTestingModule({
    // The panel body is a `@defer` block. Render it on demand, as the browser
    // does once the panel opens or the page goes idle.
    deferBlockBehavior: DeferBlockBehavior.Manual,
    providers: [
      provideRouter([{ path: '**', component: BlankPage }]),
      { provide: TaxonomyNavStore, useValue: { browse: signal(menu) } },
    ],
  });
  const fixture = TestBed.createComponent(Host);
  fixture.autoDetectChanges();
  const root = fixture.nativeElement as HTMLElement;
  document.body.appendChild(root);
  for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
  // The terms wait for the first browser render (`BrowsePanel.ready`).
  await fixture.whenStable();
  fixture.detectChanges();
  return {
    fixture,
    root,
    host: root.querySelector<HTMLElement>('aec-browse-menu')!,
    trigger: root.querySelector<HTMLAnchorElement>('a[aria-controls]')!,
    panel: () => root.querySelector<HTMLElement>(`#${BROWSE_PANEL_ID}`)!,
    settle: async () => {
      fixture.detectChanges();
      await fixture.whenStable();
    },
  };
}

describe('BrowseMenu', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.useRealTimers());

  it('is a link to /products that controls a closed panel, with no aria-haspopup', async () => {
    const { trigger, panel } = await render();
    expect(trigger.textContent?.trim()).toBe('Browse');
    expect(trigger.getAttribute('href')).toBe('/products');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBe(BROWSE_PANEL_ID);
    // Disclosure navigation, not an ARIA menu (DESIGN.md §5).
    expect(trigger.hasAttribute('aria-haspopup')).toBe(false);
    expect(panel().hidden).toBe(true);
    expect(panel().querySelector('[role="menu"], [role="menuitem"]')).toBeNull();
  });

  it('renders the five columns in order, each list named by its overline', async () => {
    const { panel } = await render();
    const labels = Array.from(panel().querySelectorAll('.aec-overline')).map((p) =>
      p.textContent?.trim(),
    );
    expect(labels).toEqual([
      'Explore',
      'Key categories',
      'Categories',
      'Phases',
      'Audiences',
      'Trades',
    ]);
    for (const list of Array.from(panel().querySelectorAll('ul'))) {
      const id = list.getAttribute('aria-labelledby')!;
      expect(panel().querySelector(`#${id}`), id).not.toBeNull();
    }
    const hrefs = Array.from(panel().querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([
      '/products',
      '/categories/ai',
      '/categories/project-management',
      '/categories/field',
      '/categories',
      '/phases/design',
      '/phases',
      '/audiences/owners',
      '/audiences',
      '/trades/hvac',
      '/trades',
    ]);
    expect(panel().textContent).toContain('See all categories');
    expect(panel().textContent).toContain(
      'Key categories are chosen by AEC Integrations. Other lists show most products first. Phases in project order.',
    );
  });

  it('prints counts in words, singular and plural', async () => {
    const { panel } = await render();
    const all = panel().querySelector('a[href="/products"]')!;
    expect(all.textContent?.replace(/\s+/g, ' ').trim()).toBe('All products 486 products');
    const pm = panel().querySelector('a[href="/categories/project-management"]')!;
    expect(pm.textContent?.replace(/\s+/g, ' ').trim()).toBe('Project Management 1 product');
  });

  it('renders "All products" with no count when the API omits the total', async () => {
    const { panel } = await render({ ...MENU, totalProducts: undefined });
    const all = panel().querySelector('a[href="/products"]')!;
    expect(all.textContent?.trim()).toBe('All products');
    expect(all.textContent).not.toContain('undefined');
  });

  it('keeps every index link when the taxonomy fetch has not landed or failed', async () => {
    const { panel } = await render(EMPTY_BROWSE_MENU);
    const hrefs = Array.from(panel().querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/products', '/categories', '/phases', '/audiences', '/trades']);
  });

  it('opens on hover after the intent delay, and closes after the grace when the pointer leaves', async () => {
    const { host, trigger, panel, settle } = await render();
    // Fake time: the 70ms and 260ms delays are stepped, never slept.
    vi.useFakeTimers();
    host.dispatchEvent(new MouseEvent('mouseenter'));
    await settle();
    // Not yet: a pointer passing over "Browse" does not flash the panel.
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    vi.advanceTimersByTime(70);
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(panel().hidden).toBe(false);

    host.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(259);
    await settle();
    // Still open inside the grace: the pointer can cross the gap to the panel.
    expect(panel().hidden).toBe(false);
    host.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(1000);
    await settle();
    expect(panel().hidden).toBe(false);

    host.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(260);
    await settle();
    expect(panel().hidden).toBe(true);
  });

  it('opens on the down arrow and moves focus to "All products"', async () => {
    const { trigger, panel, settle } = await render();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(panel().querySelector('a[href="/products"]'));
  });

  it('Escape inside closes and returns focus to "Browse"', async () => {
    const { trigger, panel, settle } = await render();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    await settle();
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await settle();
    expect(panel().hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it('Escape elsewhere on the page closes a hover-opened panel', async () => {
    const { host, root, panel, settle } = await render();
    vi.useFakeTimers();
    host.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(70);
    await settle();
    expect(panel().hidden).toBe(false);
    root
      .querySelector('#outside')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(panel().hidden).toBe(true);
  });

  it('closes when focus leaves, but not on a press inside the panel (Safari click)', async () => {
    const { trigger, panel, settle } = await render();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    await settle();
    const first = panel().querySelector<HTMLAnchorElement>('a[href="/categories/ai"]')!;
    first.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    first.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    await settle();
    expect(panel().hidden).toBe(false);

    first.dispatchEvent(new Event('pointerup', { bubbles: true }));
    first.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    await settle();
    expect(panel().hidden).toBe(true);
  });

  // AECI-2120 (WCAG 2.5.2): a press cancelled by moving off must change nothing. "Browse" is a
  // link, so moving off with the button down starts a native drag, and the browser sends no
  // `mouseleave` until the drop. The drop outside the host must close the panel as leaving does.
  describe('a press dragged off and released (AECI-2120)', () => {
    async function hoverOpen() {
      const r = await render();
      vi.useFakeTimers();
      r.host.dispatchEvent(new MouseEvent('mouseenter'));
      vi.advanceTimersByTime(70);
      await r.settle();
      expect(r.panel().hidden).toBe(false);
      return r;
    }

    it('closes after the grace when the drop lands outside, as hover alone does', async () => {
      const { trigger, panel, settle } = await hoverOpen();
      trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      // Chromium cancels the pointer when the drag starts. No mouseleave follows.
      document.dispatchEvent(new Event('pointercancel'));
      trigger.dispatchEvent(
        new MouseEvent('dragend', { bubbles: true, clientX: 600, clientY: 500 }),
      );
      vi.advanceTimersByTime(259);
      await settle();
      expect(panel().hidden).toBe(false);
      vi.advanceTimersByTime(1);
      await settle();
      expect(panel().hidden).toBe(true);
    });

    it('keeps the panel when the drop lands back inside it', async () => {
      const { trigger, panel, settle } = await hoverOpen();
      const inside = panel().querySelector<HTMLAnchorElement>('a[href="/products"]')!;
      // jsdom has no hit testing, so stand in for it.
      const doc = document as unknown as { elementFromPoint?: (x: number, y: number) => Element };
      const original = doc.elementFromPoint;
      doc.elementFromPoint = () => inside;
      try {
        trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        trigger.dispatchEvent(
          new MouseEvent('dragend', { bubbles: true, clientX: 40, clientY: 80 }),
        );
        vi.advanceTimersByTime(1000);
        await settle();
        expect(panel().hidden).toBe(false);
      } finally {
        if (original) doc.elementFromPoint = original;
        else delete doc.elementFromPoint;
      }
    });

    it('ends the press on a release anywhere, so a later blur to nowhere closes', async () => {
      const { trigger, panel, settle } = await hoverOpen();
      trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      // Released outside the host: the host's own pointerup never fires.
      document.body.dispatchEvent(new Event('pointerup', { bubbles: true }));
      trigger.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
      await settle();
      expect(panel().hidden).toBe(true);
    });
  });

  it('closes after a destination is chosen', async () => {
    const { trigger, panel, settle } = await render();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    await settle();
    panel().querySelector<HTMLAnchorElement>('a[href="/trades/hvac"]')!.click();
    await settle();
    expect(panel().hidden).toBe(true);
    expect(TestBed.inject(Router).url).toBe('/trades/hvac');
  });

  it('panel links are plain hrefs that the eager panel box routes, so they work unhydrated', async () => {
    const { panel } = await render();
    for (const link of Array.from(panel().querySelectorAll('a'))) {
      // No RouterLink and no listener inside the lazy body: nothing to replay.
      expect(link.hasAttribute('ng-reflect-router-link')).toBe(false);
      expect(link.hasAttribute('jsaction')).toBe(false);
    }
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    panel().querySelector('a[href="/phases"]')!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await TestBed.inject(Router).navigateByUrl('/'); // reset
  });

  it('leaves a modified click to the browser (new tab or window)', async () => {
    const { panel } = await render();
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
    panel().querySelector('a[href="/phases"]')!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(TestBed.inject(Router).url).not.toBe('/phases');
  });

  it('draws the Clay cue only while open', async () => {
    const { trigger, settle } = await render();
    const cue = trigger.querySelector('[data-browse-cue]')!;
    expect(cue.getAttribute('aria-hidden')).toBe('true');
    expect(cue.classList).toContain('[scale:0_1]');
    // No Tailwind scale variable: it is invalid in the inlined critical CSS (AECI-1852).
    expect(cue.className).not.toContain('scale-x-0');
    expect(cue.className).toContain('transition-transform');
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(cue.classList).toContain('[scale:none]');
    expect(cue.classList).not.toContain('[scale:0_1]');
    expect(cue.className).toContain('bg-(--accent-secondary)');
  });

  it('pins panel destinations at weight 400 and gives them a Forest ring', async () => {
    const { panel } = await render();
    for (const link of Array.from(panel().querySelectorAll('a'))) {
      expect(link.className, link.getAttribute('href')!).toContain(
        'focus-visible:outline-(--accent-primary)',
      );
      expect(link.className).not.toContain('font-medium');
      expect(link.className).not.toContain('font-semibold');
    }
    for (const text of Array.from(panel().querySelectorAll('a > span:first-child'))) {
      expect(text.className).toContain('font-normal');
    }
  });
});

describe('isBrowseSection', () => {
  it.each([
    ['/products', true],
    ['/products/procore?tab=reviews', true],
    ['/categories#top', true],
    ['/audiences/owners', true],
    ['/trades', true],
    ['/phases/design', true],
    ['/', false],
    ['/productsx', false],
    ['/vendors/autodesk', false],
    ['/docs/trust/how-ranking-works', false],
  ])('%s → %s', (url, expected) => {
    expect(isBrowseSection(url)).toBe(expected);
  });
});
