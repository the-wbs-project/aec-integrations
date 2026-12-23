/**
 * AECI-2550: heatmap points and click capture never come from a product page or
 * `/account/stack`, the two pages with a My stack control that could pair a reader with a
 * product. Every other page keeps them (`posthog-heatmap-scrubber.ts`).
 */
import type { CaptureResult } from 'posthog-js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { beforeSend } from './posthog-sdk';
import {
  isHeatmapPrivatePage,
  scrubPrivatePageCapture,
  watchPrivatePointer,
} from './posthog-heatmap-scrubber';

const ORIGIN = 'https://www.aecintegrations.com';
const point = (type = 'click') => ({ x: 10, y: 20, target_fixed: false, type });

function heatmap(data: Record<string, unknown>): CaptureResult {
  return {
    uuid: 'u',
    event: '$$heatmap',
    properties: { $current_url: `${ORIGIN}/about`, $heatmap_data: data },
  } as unknown as CaptureResult;
}

function click(event: string, props: Record<string, unknown>): CaptureResult {
  return { uuid: 'u', event, properties: props } as unknown as CaptureResult;
}

describe('isHeatmapPrivatePage', () => {
  it('is true on a product page and the stack page only', () => {
    for (const path of [
      '/products/revit',
      '/products/revit/',
      '/account/stack',
      '/account/stack/',
    ]) {
      expect(isHeatmapPrivatePage(path), path).toBe(true);
    }
    for (const path of [
      '/',
      '/products',
      '/products/revit/review',
      '/products/a/integrations/b',
      '/account',
      '/categories/bim',
      '/vendors/acme',
    ]) {
      expect(isHeatmapPrivatePage(path), path).toBe(false);
    }
  });

  it('ignores the query, the fragment and a locale prefix', () => {
    expect(isHeatmapPrivatePage('/products/revit?tab=integrations#top')).toBe(true);
    expect(isHeatmapPrivatePage('/fr-CA/products/revit')).toBe(true);
  });
});

describe('scrubPrivatePageCapture on $$heatmap', () => {
  it('drops the product page and stack page points and keeps every other page', () => {
    const out = scrubPrivatePageCapture(
      heatmap({
        [`${ORIGIN}/products/revit`]: [point(), point('deadclick'), point('rageclick')],
        [`${ORIGIN}/products/revit?x=1#y`]: [point('mousemove')],
        [`${ORIGIN}/account/stack`]: [point()],
        [`${ORIGIN}/products`]: [point()],
        [`${ORIGIN}/vendors/acme`]: [point('mousemove')],
      }),
    );
    expect(Object.keys(out!.properties['$heatmap_data'] as object)).toEqual([
      `${ORIGIN}/products`,
      `${ORIGIN}/vendors/acme`,
    ]);
    expect(JSON.stringify(out)).not.toContain('revit');
    expect(JSON.stringify(out)).not.toContain('/account/stack');
  });

  it('drops the whole event when only private pages are left', () => {
    expect(
      scrubPrivatePageCapture(
        heatmap({
          [`${ORIGIN}/products/revit`]: [point()],
          [`${ORIGIN}/account/stack`]: [point()],
        }),
      ),
    ).toBeNull();
  });

  it('drops an entry with no readable page, and an event with no data', () => {
    expect(scrubPrivatePageCapture(heatmap({ 'not a url': [point()] }))).toBeNull();
    expect(
      scrubPrivatePageCapture(click('$$heatmap', { $current_url: `${ORIGIN}/about` })),
    ).toBeNull();
  });

  it('scrubs each kept address as the URL sanitizer does, merging what then matches', () => {
    const out = scrubPrivatePageCapture(
      heatmap({
        [`${ORIGIN}/auth/login?return=%2Fproducts%2Frevit`]: [point()],
        [`${ORIGIN}/auth/login?return=%2Fproducts%2Fprocore`]: [point('mousemove')],
        [`${ORIGIN}/unsubscribe?token=secret`]: [point()],
      }),
    );
    const data = out!.properties['$heatmap_data'] as Record<string, unknown[]>;
    expect(data[`${ORIGIN}/auth/login?return=%2Fproducts%2F%3Aslug`]).toHaveLength(2);
    expect(data[`${ORIGIN}/unsubscribe`]).toHaveLength(1);
    expect(JSON.stringify(out)).not.toMatch(/revit|procore|secret/);
  });
});

// AECI-2681, D8: a browse page keeps its heatmap, less the points on a My stack control.
describe('watchPrivatePointer', () => {
  type Listener = (event: unknown) => void;
  const listeners = new Map<string, Listener>();
  const win = {
    scrollX: 0,
    scrollY: 200,
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const target = (inside: boolean) => ({
    closest: (selector: string) => (inside && selector === '.ph-no-capture' ? {} : null),
  });
  const fire = (type: string, clientX: number, clientY: number, inside: boolean) =>
    listeners.get(type)!({ clientX, clientY, target: target(inside) });
  const at = (x: number, y: number, type = 'click') => ({ x, y, target_fixed: false, type });
  const sent = (...points: unknown[]) =>
    scrubPrivatePageCapture(heatmap({ [`${ORIGIN}/products`]: points }))?.properties[
      '$heatmap_data'
    ] as Record<string, unknown[]> | undefined;
  let stop = (): void => undefined;

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('drops a click on a private control, and keeps one beside it', () => {
    stop = watchPrivatePointer(win as unknown as Window);
    fire('click', 138, 348, true);
    fire('click', 600, 348, false);
    // Page position (scrolled by 200), and screen position for a fixed or sticky part.
    expect(sent(at(138, 548), at(138, 548, 'rageclick'), at(138, 348), at(600, 548))).toEqual({
      [`${ORIGIN}/products`]: [at(600, 548)],
    });
    // Nothing left: no event.
    expect(sent(at(138, 548))).toBeUndefined();
  });

  it('drops the point of a mouse that rests on one, but not of a mouse that passes over', () => {
    vi.useFakeTimers();
    stop = watchPrivatePointer(win as unknown as Window);
    fire('mousemove', 100, 100, true);
    vi.advanceTimersByTime(300);
    fire('mousemove', 700, 100, false);
    vi.advanceTimersByTime(600);
    expect(sent(at(100, 300, 'mousemove'))).toBeDefined();
    fire('mousemove', 120, 100, true);
    // A scroll before posthog-js takes the point moves the page position with it.
    win.scrollY = 260;
    vi.advanceTimersByTime(500);
    win.scrollY = 200;
    expect(sent(at(120, 360, 'mousemove'), at(700, 300, 'mousemove'))).toEqual({
      [`${ORIGIN}/products`]: [at(700, 300, 'mousemove')],
    });
  });

  it('holds a bounded number of positions, the newest', () => {
    stop = watchPrivatePointer(win as unknown as Window);
    fire('click', 1, 1, true);
    for (let i = 0; i < 1_000; i++) fire('click', 10 + i, 1, true);
    expect(sent(at(1, 201))).toBeDefined();
    expect(sent(at(1_009, 201))).toBeUndefined();
  });
});

describe('scrubPrivatePageCapture on click events', () => {
  it('drops a dead click, rage click or autocapture from a private page', () => {
    for (const name of ['$dead_click', '$rageclick', '$autocapture']) {
      expect(
        scrubPrivatePageCapture(click(name, { $pathname: '/products/revit' })),
        name,
      ).toBeNull();
      expect(
        scrubPrivatePageCapture(click(name, { $current_url: `${ORIGIN}/account/stack` })),
        name,
      ).toBeNull();
    }
  });

  it('keeps them on every other page', () => {
    const event = click('$dead_click', { $pathname: '/products' });
    expect(scrubPrivatePageCapture(event)).toBe(event);
  });

  it('passes every other event through, the product page view included', () => {
    const view = click('$pageview', { $pathname: '/products/revit' });
    expect(scrubPrivatePageCapture(view)).toBe(view);
    expect(scrubPrivatePageCapture(null)).toBeNull();
  });
});

describe('beforeSend runs it', () => {
  it('drops a product page heatmap and a stack page dead click through the whole pipeline', () => {
    expect(beforeSend(heatmap({ [`${ORIGIN}/products/revit`]: [point()] }))).toBeNull();
    expect(beforeSend(click('$dead_click', { $pathname: '/account/stack' }))).toBeNull();
    const kept = beforeSend(heatmap({ [`${ORIGIN}/products`]: [point()] }));
    expect(Object.keys(kept!.properties['$heatmap_data'] as object)).toEqual([
      `${ORIGIN}/products`,
    ]);
  });
});
