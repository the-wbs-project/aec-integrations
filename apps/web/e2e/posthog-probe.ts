/**
 * AECI-2568: proof that the PostHog client is running, using only an event the
 * Privacy Policy allows before consent.
 *
 * The consent specs must fail rather than pass on silence: a client that never booted,
 * or one posthog-js silenced as a bot, sends nothing, and "nothing non-operational was
 * sent" would then pass by accident. They used to require the `app_started` beacon for
 * this. AECI-2568 retired that beacon, because the policy limits pre-consent telemetry to
 * error reports and performance measurements. So the specs throw one uncaught error and
 * require the `$exception` report it produces.
 */
import type { Page } from '@playwright/test';

/** The message of the deliberate error, so a reader of the attached requests can spot it. */
export const PROBE_ERROR_MESSAGE = 'aeci-e2e-exception-probe';

/** Throw one uncaught error in the page. PostHog's exception autocapture reports it. */
export async function provokeException(page: Page): Promise<void> {
  await page.evaluate((message) => {
    setTimeout(() => {
      throw new Error(message);
    }, 0);
  }, PROBE_ERROR_MESSAGE);
}
