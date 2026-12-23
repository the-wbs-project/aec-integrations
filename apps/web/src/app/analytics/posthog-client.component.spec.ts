/**
 * Tier 2 init contract (AECI-643 / `docs/POSTHOG_MIGRATION_SPEC.md` §3.3, D2).
 *
 * This is the ONE spec that drives the real `createPostHogClient`, against the
 * mocked `posthog-js` module, so the exact options handed to `posthog.init` are
 * asserted rather than assumed. `.component.spec.ts` so it runs under
 * `ng test` — `analyticsDimensions()` reads `<html lang>` / `data-theme`.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('posthog-js/dist/module.full.no-external', async () => {
  const { posthogJsModuleMock } = await import('./posthog-js.harness');
  return posthogJsModuleMock();
});

// AECI-2502: records how many `init` calls had happened when the attribution
// build was evaluated. It must load after the bundle and before `init`.
const attribution = vi.hoisted(() => ({ initCallsWhenLoaded: -1 }));
vi.mock('posthog-js/dist/web-vitals-with-attribution', async () => {
  const { posthogJsFake: fake } = await import('./posthog-js.harness');
  attribution.initCallsWhenLoaded = fake.init.mock.calls.length;
  return {};
});

import {
  createPostHogClient,
  TIER_2_OPERATIONAL_CONFIG,
  TIER_3_PRODUCT_ANALYTICS_CONFIG,
} from './posthog-client';
import { lastInitConfig, posthogJsFake, resetPosthogJsFake } from './posthog-js.harness';

type GlobalWithConfig = { __AECI_POSTHOG__?: unknown };

const CONFIG = { key: 'phc_abc', host: 'https://us.i.posthog.com' };

function setDnt(value: string | undefined): void {
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value });
}

beforeEach(() => {
  resetPosthogJsFake();
  (globalThis as GlobalWithConfig).__AECI_POSTHOG__ = CONFIG;
  setDnt(undefined);
});

afterEach(() => {
  delete (globalThis as GlobalWithConfig).__AECI_POSTHOG__;
  setDnt(undefined);
});

describe('createPostHogClient — Tier 2 operational init (§3.3)', () => {
  it('initialises with the injected key + host and returns the client', async () => {
    const client = await createPostHogClient();
    expect(client).toBe(posthogJsFake);
    expect(posthogJsFake.init).toHaveBeenCalledTimes(1);
    expect(posthogJsFake.init.mock.calls[0][0]).toBe(CONFIG.key);
    expect(lastInitConfig()['api_host']).toBe(CONFIG.host);
  });

  it('writes nothing persistent: persistence is memory-only', async () => {
    await createPostHogClient();
    expect(lastInitConfig()['persistence']).toBe('memory');
  });

  it('captures no pageviews, no pageleave, and no autocapture before consent', async () => {
    await createPostHogClient();
    const cfg = lastInitConfig();
    expect(cfg['capture_pageview']).toBe(false);
    expect(cfg['capture_pageleave']).toBe(false);
    expect(cfg['autocapture']).toBe(false);
  });

  it('keeps session recording OFF (D5)', async () => {
    await createPostHogClient();
    expect(lastInitConfig()['disable_session_recording']).toBe(true);
  });

  // AECI-2563: heatmaps and dead clicks are usage data, which the Privacy Policy says
  // depends on consent. The production project has heatmaps on, so the client must pin
  // both off before consent rather than leave them to the project setting.
  it('pins heatmaps and dead clicks off before consent', async () => {
    await createPostHogClient();
    const cfg = lastInitConfig();
    expect(cfg['capture_heatmaps']).toBe(false);
    expect(cfg['capture_dead_clicks']).toBe(false);
  });

  // AECI-2578: surveys, product tours and conversations default ON in posthog-js. A
  // PostHog project setting must never be enough to run one before consent.
  it('pins surveys, product tours and conversations off before consent', async () => {
    await createPostHogClient();
    const cfg = lastInitConfig();
    expect(cfg['disable_surveys']).toBe(true);
    expect(cfg['disable_product_tours']).toBe(true);
    expect(cfg['disable_conversations']).toBe(true);
  });

  it('enables the two operational signals: exceptions + web vitals', async () => {
    await createPostHogClient();
    const cfg = lastInitConfig();
    expect(cfg['capture_exceptions']).toBe(true);
    expect(cfg['capture_performance']).toEqual({ web_vitals: true, web_vitals_attribution: true });
  });

  it('loads the web-vitals attribution build before init (AECI-2502)', async () => {
    await createPostHogClient();
    expect(attribution.initCallsWhenLoaded).toBe(0);
  });

  // AECI-2550: a heatmap or dead click is the click position on an address. Pinning
  // both off site-wide ended them everywhere. Now they are off before consent (AECI-2563, the
  // test above, with My stack on or off), follow the project setting at
  // Tier 3, and `before_send` drops them on a product page and `/account/stack`
  // (`posthog-heatmap-scrubber.ts`), where a click on a My stack control could pair the
  // reader with a product.
  it('pins heatmaps and dead clicks off before consent where My stack is on, and drops a product page heatmap', async () => {
    const g = globalThis as { __AECI_MY_STACK__?: unknown };
    g.__AECI_MY_STACK__ = { enabled: true };
    try {
      await createPostHogClient();
      const cfg = lastInitConfig();
      expect(cfg['capture_heatmaps']).toBe(false);
      expect(cfg['capture_dead_clicks']).toBe(false);
      const beforeSend = cfg['before_send'] as (e: unknown) => unknown;
      const heatmap = {
        event: '$$heatmap',
        properties: {
          $heatmap_data: {
            'https://www.aecintegrations.com/products/revit': [{ x: 1, y: 2, type: 'click' }],
          },
        },
      };
      expect(beforeSend(heatmap)).toBeNull();
    } finally {
      delete g.__AECI_MY_STACK__;
    }
  });

  it('sets respect_dnt FALSE so DNT does not suppress the operational slice (D2)', async () => {
    // `respect_dnt: true` makes posthog-js treat DNT as a hard opt-out, which
    // drops EVERY event on the instance, `$exception` and `$web_vitals`
    // included. DNT/GPC gating belongs to `ConsentService`, product slice only.
    await createPostHogClient();
    expect(lastInitConfig()['respect_dnt']).toBe(false);
    expect(TIER_2_OPERATIONAL_CONFIG.respect_dnt).toBe(false);
  });

  it('still initialises with the identical config when the browser sends DNT', async () => {
    setDnt('1');
    await createPostHogClient();
    expect(posthogJsFake.init).toHaveBeenCalledTimes(1);
    expect(lastInitConfig()['persistence']).toBe('memory');
    expect(lastInitConfig()['respect_dnt']).toBe(false);
  });

  it('registers the locale + theme dimensions from the loaded callback', async () => {
    document.documentElement.lang = 'en-US';
    await createPostHogClient();
    const loaded = lastInitConfig()['loaded'] as (ph: typeof posthogJsFake) => void;
    loaded(posthogJsFake);
    expect(posthogJsFake.register).toHaveBeenCalledWith({ locale: 'en-US', theme: 'light' });
  });

  it('never injects a remote script (CSP script-src stays untouched)', async () => {
    await createPostHogClient();
    expect(lastInitConfig()['disable_external_dependency_loading']).toBe(true);
  });

  it('wires before_send to strip ?token= from $current_url', async () => {
    await createPostHogClient();
    const beforeSend = lastInitConfig()['before_send'] as (
      cr: { properties: Record<string, unknown> } | null,
    ) => { properties: Record<string, unknown> } | null;
    expect(typeof beforeSend).toBe('function');
    const out = beforeSend({
      properties: { $current_url: 'https://www.aecintegrations.com/unsubscribe?token=s3cret' },
    });
    expect(out?.properties['$current_url']).toBe('https://www.aecintegrations.com/unsubscribe');
  });

  it('wires before_send to strip identifiers from web-vitals attribution (AECI-2502)', async () => {
    await createPostHogClient();
    const beforeSend = lastInitConfig()['before_send'] as (cr: unknown) => unknown;
    const userId = '9ce19c73-6d54-4b97-b6bf-c724ab8e9bad';
    const out = beforeSend({
      event: '$web_vitals',
      properties: {
        $web_vitals_INP_event: {
          name: 'INP',
          attribution: { interactionTarget: `td>#vendor-seat-remove-start-${userId}` },
        },
      },
    });
    expect(JSON.stringify(out)).not.toContain(userId);
  });

  it('wires before_send to drop an exception thrown by a browser-injected script', async () => {
    await createPostHogClient();
    const beforeSend = lastInitConfig()['before_send'] as (
      cr: { event: string; properties: Record<string, unknown> } | null,
    ) => unknown;
    const out = beforeSend({
      event: '$exception',
      properties: {
        $exception_values: [
          "undefined is not an object (evaluating 'window.ethereum.selectedAddress = undefined')",
        ],
      },
    });
    expect(out).toBeNull();
  });

  it('wires before_send to drop the CefSharp scanner rejection, Error and UnhandledRejection copies (AECI-2458)', async () => {
    await createPostHogClient();
    const beforeSend = lastInitConfig()['before_send'] as (cr: unknown) => unknown;
    const signature = 'Object Not Found Matching Id:2, MethodName:update, ParamCount:4';
    for (const value of [
      signature,
      `Non-Error promise rejection captured with value: ${signature}`,
    ]) {
      const out = beforeSend({
        event: '$exception',
        properties: { $exception_list: [{ type: 'Error', value }], $exception_values: [value] },
      });
      expect(out).toBeNull();
    }
  });

  it('wires before_send to keep a near miss of the CefSharp signature', async () => {
    await createPostHogClient();
    const beforeSend = lastInitConfig()['before_send'] as (cr: unknown) => unknown;
    const value = 'Object Not Found Matching Id:2, MethodName:update, ParamCount:4 in widget';
    const event = {
      event: '$exception',
      properties: { $exception_list: [{ type: 'Error', value }], $exception_values: [value] },
    };
    expect(beforeSend(event)).not.toBeNull();
  });

  it('wires before_send to drop autocapture\'s masked "Script error."', async () => {
    await createPostHogClient();
    const beforeSend = lastInitConfig()['before_send'] as (cr: unknown) => unknown;
    const out = beforeSend({
      event: '$exception',
      properties: {
        $exception_list: [
          { type: 'Error', value: 'Script error.', mechanism: { synthetic: true } },
        ],
      },
    });
    expect(out).toBeNull();
  });

  it('returns null (and never inits) when the injected config is absent', async () => {
    delete (globalThis as GlobalWithConfig).__AECI_POSTHOG__;
    expect(await createPostHogClient()).toBeNull();
    expect(posthogJsFake.init).not.toHaveBeenCalled();
  });

  it('swallows an init failure rather than breaking the app', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    posthogJsFake.init.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await createPostHogClient()).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('TIER_3_PRODUCT_ANALYTICS_CONFIG — the upgrade delta (§3.3)', () => {
  it('moves persistence to localStorage and turns pageviews on', () => {
    expect(TIER_3_PRODUCT_ANALYTICS_CONFIG).toEqual({
      persistence: 'localStorage+cookie',
      capture_pageview: 'history_change',
      capture_pageleave: 'if_capture_pageview',
      capture_heatmaps: null,
      capture_dead_clicks: null,
      disable_surveys: true,
      disable_product_tours: true,
      disable_conversations: true,
    });
  });

  // AECI-2578: consent does not turn surveys, tours or conversations on. `set_config`
  // merges the delta over the Tier 2 config, so check the merged result as well.
  it('keeps surveys, product tours and conversations off after consent', () => {
    const upgraded = { ...TIER_2_OPERATIONAL_CONFIG, ...TIER_3_PRODUCT_ANALYTICS_CONFIG };
    for (const cfg of [TIER_3_PRODUCT_ANALYTICS_CONFIG, upgraded]) {
      expect(cfg.disable_surveys).toBe(true);
      expect(cfg.disable_product_tours).toBe(true);
      expect(cfg.disable_conversations).toBe(true);
    }
  });

  // AECI-2550: `null`, never `undefined`. posthog-js's `set_config` skips an `undefined`
  // value, so Tier 2's `false` would stay and consent would never restore heatmaps.
  it('hands heatmaps and dead clicks back to the project with null, which set_config copies', () => {
    expect(TIER_3_PRODUCT_ANALYTICS_CONFIG.capture_heatmaps).toBeNull();
    expect(TIER_3_PRODUCT_ANALYTICS_CONFIG.capture_dead_clicks).toBeNull();
  });
});
