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
import { scrubPrivatePageCapture, watchPrivatePointer } from './posthog-heatmap-scrubber';
import { scrubStackEvent } from './posthog-stack-scrubber';
import { sanitizePostHogEvent } from './posthog-url-sanitizer';
import { sanitizeWebVitalsEvent } from './posthog-web-vitals-sanitizer';

// AECI-2681: a heatmap point names no target, so this notes which positions were taken on
// a My stack control. In memory only. `beforeSend` drops those points.
if (typeof window !== 'undefined') watchPrivatePointer(window);

export default posthog;

/**
 * The `before_send` pipeline. It drops exceptions thrown by browser-injected
 * scripts and autocapture's masked cross-origin "Script error.", strips
 * `?token=` from URL properties, reduces web-vitals attribution to an
 * allowlist with cleaned selectors, drops or scrubs a My stack event, then
 * drops heatmap points and click capture from a product page or `/account/stack`
 * (both AECI-2550), before any event leaves the browser.
 *
 * Heatmaps and dead clicks are not pinned off in the client: the project setting
 * decides, and `scrubPrivatePageCapture` keeps them off the two pages where a My
 * stack control could pair a reader with a product (`posthog-heatmap-scrubber.ts`). On
 * every other page it drops the points taken on a My stack control (AECI-2681).
 */
export function beforeSend(event: CaptureResult | null): CaptureResult | null {
  return scrubPrivatePageCapture(
    scrubStackEvent(
      sanitizeWebVitalsEvent(
        sanitizePostHogEvent(dropMaskedScriptError(dropInjectedScriptExceptions(event))),
      ),
    ),
  );
}
