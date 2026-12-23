/**
 * AECI-2563: what the browser sends to PostHog before and after a consent choice.
 *
 * The Privacy Policy says usage data "depends on your consent". Before consent, after
 * Decline, and with Do Not Track or Global Privacy Control, only operational telemetry
 * may leave the browser: error reports and performance measurements. Until AECI-2563
 * the client left heatmaps and dead clicks to the PostHog project setting, and the
 * production project has heatmaps on, so every visitor sent click positions.
 *
 * The shared fixture answers every PostHog request and keeps its decoded text
 * (`fixtures.ts`). The fake project config below mirrors production's, with dead clicks
 * on as well, so each automatic capture the project could turn on is given the chance.
 *
 * Each test fails rather than passes on silence. posthog-js drops every capture from a
 * browser it takes for a bot, and Playwright's headless Chromium looks like one, so the
 * spec sends a desktop Chrome user agent and hides `navigator.webdriver` and the
 * `HeadlessChrome` brand. Every pre-consent case throws one uncaught error and requires
 * the `$exception` it produces (`posthog-probe.ts`), and the Accept case requires
 * `$pageview` and `$$heatmap`. No case may see `app_started` (AECI-2568).
 */
import type { BrowserContext, Page } from '@playwright/test';

import { expect, test, type PostHogRequest } from './fixtures';
import { untilAppStable, untilHydrated } from './hydration';
import { postHogEvents } from './outside-hosts';
import { provokeException } from './posthog-probe';

const CONSENT_STORAGE_KEY = 'aeci_analytics_consent';

/**
 * Events allowed before consent: the policy's error reports and performance
 * measurements, and nothing else. AECI-2568 removed the `app_started` beacon from this
 * list and from the client.
 */
const OPERATIONAL_EVENTS = new Set(['$exception', '$web_vitals']);

/** The retired page-load beacon. No case may see it, before or after consent. */
const RETIRED_BEACON = 'app_started';

/** posthog-js's heatmap flush interval (`DEFAULT_FLUSH_INTERVAL`), plus a margin. */
const HEATMAP_FLUSH_MS = 6_000;

/** posthog-js sends its queue every few seconds and on leaving a page. */
const QUEUE_FLUSH_MS = 3_500;

// The production project config (`/array/<key>/config`, read 2026-12-16), with dead
// clicks turned on too. Session recording is on at the project level; only the client's
// `disable_session_recording` keeps it off.
test.use({
  postHogRemoteConfig: {
    analytics: { endpoint: '/i/v0/e/' },
    autocaptureExceptions: true,
    autocapture_opt_out: false,
    captureDeadClicks: true,
    capturePerformance: { network_timing: true, web_vitals: true },
    conversations: false,
    elementsChainAsString: true,
    errorTracking: { autocaptureExceptions: true, suppressionRules: [] },
    hasFeatureFlags: false,
    heatmaps: { captureMode: 'all', urlAllowlist: [], urlAllowlistEnforced: false },
    logs: { captureConsoleLogs: false },
    productTours: false,
    sessionRecording: { endpoint: '/s/', recorderVersion: 'v2', version: 1 },
    siteApps: [],
    supportedCompression: ['gzip', 'gzip-js'],
    surveys: false,
  },
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
});

/** Hide the two signals posthog-js reads as "bot" besides the user agent. */
async function lookLikeABrowser(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
    Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined });
  });
}

/** Click and move over the page body, then wait past a heatmap flush and a queue flush. */
async function interact(page: Page): Promise<void> {
  const heading = page.locator('h1').first();
  await expect(heading).toBeVisible();
  await heading.click();
  await page.mouse.move(300, 300);
  await page.mouse.move(420, 360);
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(HEATMAP_FLUSH_MS);
  await page.waitForTimeout(QUEUE_FLUSH_MS);
}

/** Every event name the requests carried, in order. */
function eventNames(requests: readonly PostHogRequest[]): string[] {
  return requests.flatMap((r) => postHogEvents(r.text)).map((e) => e.event);
}

/**
 * The requests that are not operational: any request other than the project config
 * read, or an event request with any event outside {@link OPERATIONAL_EVENTS}. An event
 * request with no readable event counts too, so an unknown encoding cannot pass.
 */
function nonOperational(requests: readonly PostHogRequest[]): string[] {
  const out: string[] = [];
  for (const r of requests) {
    if (/^GET \S+\/array\/[^/]+\/config(?:\.js)?$/.test(r.line)) continue;
    const events = postHogEvents(r.text);
    if (events.length === 0) {
      out.push(`${r.line} (no readable event)`);
      continue;
    }
    for (const e of events) if (!OPERATIONAL_EVENTS.has(e.event)) out.push(`${r.line} ${e.event}`);
  }
  return out;
}

/** What the browser keeps that names PostHog: localStorage keys and cookie names. */
async function postHogStorage(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const keys = Object.keys(localStorage).filter((k) => /ph_|posthog/i.test(k));
    const cookies = document.cookie
      .split(';')
      .map((c) => c.trim().split('=')[0])
      .filter((k) => /ph_|posthog/i.test(k));
    return [...keys, ...cookies];
  });
}

async function attachRequests(name: string, requests: readonly PostHogRequest[]): Promise<void> {
  await test.info().attach(name, {
    body: JSON.stringify(
      requests.map((r) => ({ line: r.line, events: postHogEvents(r.text).map((e) => e.event) })),
      null,
      2,
    ),
    contentType: 'application/json',
  });
}

test.describe('PostHog before and after consent (AECI-2563)', () => {
  test.beforeEach(async ({ context }) => {
    await lookLikeABrowser(context);
  });

  test('before any choice, only operational telemetry is sent', async ({
    page,
    postHogRequests,
  }) => {
    test.setTimeout(60_000);
    await page.goto('/about');
    // The banner shows only once the page has hydrated and no choice is stored.
    await expect(page.locator('#consent-accept')).toBeVisible();
    await provokeException(page);
    await interact(page);

    await attachRequests('posthog-before-consent', postHogRequests);
    const names = eventNames(postHogRequests);
    expect(names, 'the client ran and reported the probe error').toContain('$exception');
    expect(names).not.toContain(RETIRED_BEACON);
    expect(nonOperational(postHogRequests), 'non-operational PostHog requests').toEqual([]);
    expect(await postHogStorage(page), 'PostHog storage before consent').toEqual([]);
  });

  test('after Accept, page views and heatmaps follow', async ({ page, postHogRequests }) => {
    test.setTimeout(60_000);
    await page.goto('/about');
    const accept = page.locator('#consent-accept');
    await expect(accept).toBeVisible();
    await untilHydrated(accept);
    await accept.click();
    await expect(accept).toBeHidden();
    await interact(page);
    // Leaving the page sends what is still queued.
    await page.goto('/methodology');
    await page.waitForTimeout(QUEUE_FLUSH_MS);

    await attachRequests('posthog-after-accept', postHogRequests);
    const names = eventNames(postHogRequests);
    expect(names, 'events after Accept').toEqual(
      expect.arrayContaining(['$pageview', '$$heatmap']),
    );
    expect(names).not.toContain(RETIRED_BEACON);
    // Replay stays off after consent too (D5).
    expect(postHogRequests.filter((r) => /\/s\/?$/.test(r.line)).map((r) => r.line)).toEqual([]);
    expect(names).not.toContain('$snapshot');
  });

  test('after Decline, only operational telemetry is sent', async ({ page, postHogRequests }) => {
    test.setTimeout(60_000);
    await page.goto('/about');
    const decline = page.locator('#consent-decline');
    await expect(decline).toBeVisible();
    await untilHydrated(decline);
    await decline.click();
    await expect(decline).toBeHidden();
    await provokeException(page);
    await interact(page);

    await attachRequests('posthog-after-decline', postHogRequests);
    const names = eventNames(postHogRequests);
    expect(names, 'the client ran and reported the probe error').toContain('$exception');
    expect(names).not.toContain(RETIRED_BEACON);
    expect(nonOperational(postHogRequests), 'non-operational PostHog requests').toEqual([]);
    expect(await postHogStorage(page), 'PostHog storage after Decline').toEqual([]);
  });

  // A stored "granted" is there too: the signal must win over it, which is also how a
  // visitor withdraws consent today (no in-page control exists; the next page load runs
  // at Tier 2 with heatmaps and dead clicks pinned off).
  for (const signal of ['globalPrivacyControl', 'doNotTrack'] as const) {
    test(`with ${signal} set over a stored Accept, only operational telemetry is sent`, async ({
      page,
      context,
      postHogRequests,
    }) => {
      test.setTimeout(60_000);
      await context.addInitScript(
        ([key, which]) => {
          localStorage.setItem(key, 'granted');
          if (which === 'globalPrivacyControl') {
            Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true });
          } else {
            Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1' });
          }
        },
        [CONSENT_STORAGE_KEY, signal] as const,
      );
      await page.goto('/about');
      await untilAppStable(page);
      await provokeException(page);
      await interact(page);

      await attachRequests(`posthog-with-${signal}`, postHogRequests);
      await expect(page.locator('#consent-accept')).toHaveCount(0);
      const names = eventNames(postHogRequests);
      expect(names, 'the client ran and reported the probe error').toContain('$exception');
      expect(names).not.toContain(RETIRED_BEACON);
      expect(nonOperational(postHogRequests), 'non-operational PostHog requests').toEqual([]);
      expect(await postHogStorage(page), `PostHog storage with ${signal}`).toEqual([]);
    });
  }
});
