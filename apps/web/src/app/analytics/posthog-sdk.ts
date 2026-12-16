/**
 * The lazily loaded PostHog SDK chunk (AECI-2502). `createPostHogClient`
 * imports this one module, so the initial bundle still references a single
 * lazy chunk. It also carries the `before_send` pipeline, which only runs once
 * the SDK has loaded and so has no place in the initial bundle (at its budget).
 *
 * Import order is load-bearing. ES modules evaluate their imports in order, so
 * the self-contained bundle registers its plain web-vitals callbacks first and
 * the attribution build then replaces them, before anything calls `init`.
 * See "Web-vitals attribution" in `posthog-client.ts`. Keep these two first.
 */
import posthog from 'posthog-js/dist/module.full.no-external';
import 'posthog-js/dist/web-vitals-with-attribution';
import type { CaptureResult } from 'posthog-js';

import { dropInjectedScriptExceptions, dropMaskedScriptError } from './posthog-exception-filter';
import { scrubStackEvent } from './posthog-stack-scrubber';
import { sanitizePostHogEvent } from './posthog-url-sanitizer';
import { sanitizeWebVitalsEvent } from './posthog-web-vitals-sanitizer';

export default posthog;

/**
 * The `before_send` pipeline. It drops exceptions thrown by browser-injected
 * scripts and autocapture's masked cross-origin "Script error.", strips
 * `?token=` from URL properties, reduces web-vitals attribution to an
 * allowlist with cleaned selectors, then drops or scrubs a My stack event
 * (AECI-2550), before any event leaves the browser.
 */
export function beforeSend(event: CaptureResult | null): CaptureResult | null {
  return scrubStackEvent(
    sanitizeWebVitalsEvent(
      sanitizePostHogEvent(dropMaskedScriptError(dropInjectedScriptExceptions(event))),
    ),
  );
}

/**
 * AECI-2550: heatmaps and dead clicks, pinned off on a tier where My stack is on.
 *
 * A heatmap records where a visitor clicked on which address, and it ignores
 * `ph-no-capture`. With My stack on, a click on "Add to my stack" on `/products/<slug>`
 * would pair the reader with the product, which the Privacy Policy rules out ("neither
 * your list nor your group names are sent to … our analytics provider"). Dead-click
 * capture runs from the same listener. So on such a tier both are off in the client,
 * whatever the PostHog project setting says.
 *
 * With My stack off (demo and production today) there is no stack control to click, so
 * the project setting still decides. Production has heatmaps on at the project level.
 * Switching My stack on there (AECI-2464) therefore ends production heatmaps.
 */
export const MY_STACK_PRIVACY_CONFIG = {
  capture_heatmaps: false,
  capture_dead_clicks: false,
} as const;

/**
 * {@link MY_STACK_PRIVACY_CONFIG} when the page says My stack is on
 * (`__AECI_MY_STACK__`, the `MY_STACK_ON` source), else nothing. Lives in this lazy
 * chunk, not `posthog-client.ts`, so the initial bundle does not grow.
 */
export function myStackPrivacyConfig(): Partial<typeof MY_STACK_PRIVACY_CONFIG> {
  const g = globalThis as { __AECI_MY_STACK__?: { enabled?: unknown } | null };
  return g.__AECI_MY_STACK__?.enabled === true ? MY_STACK_PRIVACY_CONFIG : {};
}
