/**
 * AECI-2550: heatmap points and click capture never come from a product page or
 * `/account/stack`, the two pages with a My stack control that could pair a reader with a
 * product. Every other page keeps them (`posthog-heatmap-scrubber.ts`).
 */
import type { CaptureResult } from 'posthog-js';
import { describe, expect, it } from 'vitest';

import { beforeSend } from './posthog-sdk';
import { isHeatmapPrivatePage, scrubPrivatePageCapture } from './posthog-heatmap-scrubber';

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
