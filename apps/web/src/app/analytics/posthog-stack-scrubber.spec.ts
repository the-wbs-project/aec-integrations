import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { CaptureResult } from 'posthog-js';
import { describe, expect, it } from 'vitest';

import {
  STACK_EVENT_PREFIX,
  isStackEventPath,
  scrubStackEvent,
  stackRouteTemplate,
} from './posthog-stack-scrubber';

/**
 * AECI-2550 (`MY_STACK_SPEC.md` §4.4): a My stack event never reaches PostHog with the
 * address of a product, and never from a page that shows one product. Plain Vitest
 * (node). The component spec `analytics.component.spec.ts` runs every `stack*` method of
 * `Analytics` through this same step.
 */

const ORIGIN = 'https://staging.aecintegrations.com';
const SLUG = 'fixture-procore';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000062';

/** An event as posthog-js builds it, with every URL property the SDK adds. */
function sdkEvent(name: string, path: string, extra: Record<string, unknown> = {}): CaptureResult {
  return {
    uuid: 'u1',
    event: name,
    properties: {
      item_count: 2,
      group_count: 1,
      $current_url: `${ORIGIN}${path}?sort=name`,
      $pathname: path,
      $host: 'staging.aecintegrations.com',
      $referrer: `${ORIGIN}/products/${SLUG}`,
      $referring_domain: 'staging.aecintegrations.com',
      $session_entry_url: `${ORIGIN}/products/${SLUG}`,
      $session_entry_pathname: `/products/${SLUG}`,
      $session_entry_referrer: '$direct',
      $prev_pageview_pathname: `/products/${SLUG}`,
      $pageview_id: 'pv1',
      ...extra,
    },
    $set_once: {
      $initial_current_url: `${ORIGIN}/products/${SLUG}`,
      $initial_pathname: `/products/${SLUG}`,
    },
  } as unknown as CaptureResult;
}

// AECI-2681, D7: "View my stack" opens the stack page from the product just saved.
describe('scrubStackEvent on every event from the stack page', () => {
  it.each(['$pageview', '$pageleave', '$web_vitals', '$identify'])(
    '%s from /account/stack does not name the product page before it',
    (name) => {
      for (const path of ['/account/stack', '/account/stack/', '/fr-CA/account/stack']) {
        const out = scrubStackEvent(sdkEvent(name, path));
        expect(out, path).not.toBeNull();
        expect(JSON.stringify(out), path).not.toContain(SLUG);
        // The page itself, the ids and the event's own properties stay.
        expect(out!.properties['$pathname']).toBe(path);
        expect(out!.properties['$pageview_id']).toBe('pv1');
      }
    },
  );

  // posthog-js stamps each metric with the page it was measured on, and sends it later.
  it('a web-vitals metric measured on the product page loses its address and keeps its numbers', () => {
    const vitals = (path: string): CaptureResult => {
      const event = sdkEvent('$web_vitals', path);
      event.properties['$web_vitals_LCP_event'] = {
        name: 'LCP',
        value: 600,
        $current_url: `https://www.aecintegrations.com/products/${SLUG}`,
      };
      return event;
    };
    const out = scrubStackEvent(vitals('/account/stack'))!;
    expect(out.properties['$web_vitals_LCP_event']).toEqual({ name: 'LCP', value: 600 });
    expect(JSON.stringify(out)).not.toContain(SLUG);
    // Any other page keeps it.
    expect(scrubStackEvent(vitals('/about'))).toEqual(vitals('/about'));
  });

  it('leaves the same event from any other page as it was', () => {
    for (const path of ['/account', '/products', `/products/${SLUG}`]) {
      const event = sdkEvent('$pageview', path);
      const before = structuredClone(event);
      expect(scrubStackEvent(event)).toEqual(before);
    }
  });
});

const PRODUCT_PAGES = [
  `/products/${SLUG}`,
  `/products/${SLUG}/`,
  `/products/${SLUG}/review`,
  `/products/${SLUG}/integrations/other`,
  `/fr-CA/products/${SLUG}`,
  '/vendors/autodesk',
  '/search',
  '/',
  '/account/stack/extra',
];

describe('isStackEventPath and stackRouteTemplate', () => {
  it('allows the stack page, the account page and the browse lists only', () => {
    expect(isStackEventPath('/account/stack')).toBe(true);
    expect(isStackEventPath('/account')).toBe(true);
    expect(isStackEventPath('/products')).toBe(true);
    expect(isStackEventPath('/products?category=bim')).toBe(true);
    expect(isStackEventPath('/categories/bim')).toBe(true);
    expect(isStackEventPath('/trades/electrical')).toBe(true);
    for (const page of PRODUCT_PAGES) expect(isStackEventPath(page), page).toBe(false);
  });

  it('reports a taxonomy page as its template', () => {
    expect(stackRouteTemplate('/categories/bim')).toBe('/categories/:slug');
    expect(stackRouteTemplate('/phases/construction/')).toBe('/phases/:slug');
    expect(stackRouteTemplate('/account/stack/')).toBe('/account/stack');
    expect(stackRouteTemplate(`/products/${SLUG}`)).toBeNull();
  });
});

describe('scrubStackEvent', () => {
  it('drops a stack event sent from any page that shows one product', () => {
    for (const page of PRODUCT_PAGES) {
      expect(scrubStackEvent(sdkEvent('stack_item_added', page)), page).toBeNull();
      expect(scrubStackEvent(sdkEvent('stack_edited', page)), page).toBeNull();
    }
  });

  it('drops a stack event with no page to check', () => {
    const event = sdkEvent('stack_edited', '/account/stack');
    delete (event.properties as Record<string, unknown>)['$pathname'];
    expect(scrubStackEvent(event)).toBeNull();
  });

  it('reduces the URLs of an allowed stack event to the route template', () => {
    const out = scrubStackEvent(sdkEvent('stack_filter_changed', '/categories/bim'));
    expect(out?.properties).toMatchObject({
      item_count: 2,
      group_count: 1,
      $current_url: `${ORIGIN}/categories/:slug`,
      $pathname: '/categories/:slug',
      $pageview_id: 'pv1',
    });
    for (const key of [
      '$referrer',
      '$referring_domain',
      '$session_entry_url',
      '$session_entry_pathname',
      '$session_entry_referrer',
      '$prev_pageview_pathname',
    ]) {
      expect(out?.properties).not.toHaveProperty(key);
    }
    expect(out?.$set_once).toEqual({});
    const text = JSON.stringify(out);
    expect(text).not.toContain(SLUG);
    expect(text).not.toContain('bim');
    expect(text).not.toContain('sort=name');
  });

  it('keeps the stack page address, which names no product', () => {
    const out = scrubStackEvent(sdkEvent('stack_edited', '/account/stack'));
    expect(out?.properties?.['$current_url']).toBe(`${ORIGIN}/account/stack`);
    expect(JSON.stringify(out)).not.toContain(SLUG);
  });

  it('passes every other event through untouched, the product page view included', () => {
    const view = sdkEvent('product_viewed', `/products/${SLUG}`, { product_id: PRODUCT_ID });
    const before = JSON.stringify(view);
    expect(JSON.stringify(scrubStackEvent(view))).toBe(before);
    expect(scrubStackEvent(null)).toBeNull();
  });
});

// The guard. The scrubber keys on the `stack_` name, so a My stack event that does not
// start with it, or a call that skips `captureStack`, would ship the page address. Each
// test reads the source, so a new event fails here before it can ship.
describe('guard: every My stack event goes through the scrubbed path', () => {
  const analyticsSource = readFileSync(join(__dirname, 'analytics.ts'), 'utf8');

  it('no `stack_` event is captured except through captureStack', () => {
    expect(analyticsSource).not.toMatch(/this\.capture\(\s*['"`]stack_/);
    const viaStack = [...analyticsSource.matchAll(/this\.captureStack\(\s*'([a-z_]+)'/g)].map(
      (m) => m[1],
    );
    expect(viaStack.length).toBeGreaterThan(0);
    for (const name of viaStack) expect(name.startsWith(STACK_EVENT_PREFIX), name).toBe(true);
  });

  it('every `stack*` method of Analytics calls captureStack', () => {
    const methods = [
      ...analyticsSource.matchAll(/^ {2}(stack[A-Z]\w*)\(input[^)]*\)[^{]*\{([\s\S]*?)^ {2}\}/gm),
    ];
    expect(methods.map((m) => m[1]).sort()).toEqual(
      [
        'stackDeleted',
        'stackDownloaded',
        'stackEdited',
        'stackFilterChanged',
        'stackItemAdded',
        'stackTotalsSwitchChanged',
      ].sort(),
    );
    for (const [, name, body] of methods) {
      expect(body, name).toMatch(/this\.captureStack\(/);
      expect(body, name).not.toMatch(/this\.capture\(/);
    }
  });

  it('My stack code calls only the `stack*` events of Analytics', () => {
    const dir = join(__dirname, '..', 'account', 'stack');
    const files = walk(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    const calls = files.flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/\banalytics\.(\w+)\(/g)].map((m) => ({
        file,
        method: m[1],
      })),
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const { file, method } of calls) expect(method, file).toMatch(/^stack[A-Z]/);
  });
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}
