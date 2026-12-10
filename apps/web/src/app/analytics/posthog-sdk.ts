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
import { sanitizePostHogEvent } from './posthog-url-sanitizer';
import { sanitizeWebVitalsEvent } from './posthog-web-vitals-sanitizer';

export default posthog;

/**
 * The `before_send` pipeline. It drops exceptions thrown by browser-injected
 * scripts and autocapture's masked cross-origin "Script error.", strips
 * `?token=` from URL properties, then reduces web-vitals attribution to an
 * allowlist with cleaned selectors, before any event leaves the browser.
 */
export function beforeSend(event: CaptureResult | null): CaptureResult | null {
  return sanitizeWebVitalsEvent(
    sanitizePostHogEvent(dropMaskedScriptError(dropInjectedScriptExceptions(event))),
  );
}
