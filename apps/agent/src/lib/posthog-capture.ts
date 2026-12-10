/**
 * One PostHog event, sent from the agent Worker (AECI-2492). ADR 0024: PostHog is the only
 * observability tool.
 *
 * Hand-rolled on purpose. The shared transport in `packages/shared/src/posthog.ts` builds on
 * `posthog-node`, which each consuming app must declare itself (that file's "pnpm trap" note). The
 * agent sends two event names and no logs or metrics, so one `fetch` to the documented
 * single-event intake is smaller than taking the dependency. That file names the intake:
 * "the working single-event endpoints are `/capture/` and `/i/v0/e/`", key in the JSON body, no
 * auth header.
 *
 * The same four rules as the shared transport:
 *
 *   1. The caller hands the returned promise to the platform (`ctx.waitUntil`, or a Flue
 *      `observe()` subscriber's return value). It never blocks an answer.
 *   2. A failed send warns and resolves. It never throws or rejects.
 *   3. No `POSTHOG_PROJECT_KEY` means no send. Unit tests run keyless.
 *   4. The response body is never read, so it is always released (`discardResponseBody`).
 *
 * Events are personless (`$process_person_profile: false`) under one fixed `distinct_id`. The
 * agent has no site sign-in in Phase A, and no Access email is ever sent.
 */

import { discardResponseBody } from '@aeci/shared/response-drain';

/** The env vars this reads. Committed per-env wrangler vars, like apps/api and apps/web. */
export type PosthogCaptureEnv = {
  POSTHOG_PROJECT_KEY?: string;
  POSTHOG_HOST?: string;
  ENV?: string;
  COMMIT_SHA?: string;
};

/** Every agent event is sent under this id. No person is ever identified. */
export const AGENT_DISTINCT_ID = 'aeci-agent';

/** Property values PostHog accepts here. Plain JSON, no `undefined`. */
export type CaptureProperties = Record<
  string,
  string | number | boolean | null | readonly unknown[] | Record<string, unknown>
>;

export async function capturePosthogEvent(
  env: PosthogCaptureEnv,
  event: string,
  properties: CaptureProperties,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const key = env.POSTHOG_PROJECT_KEY;
  const host = env.POSTHOG_HOST;
  if (!key || !host) return;

  try {
    const res = await fetcher(`${host.replace(/\/+$/, '')}/i/v0/e/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        event,
        distinct_id: AGENT_DISTINCT_ID,
        properties: {
          ...properties,
          $process_person_profile: false,
          app: 'aeci',
          service: 'aeci-agent',
          env: env.ENV ?? 'unknown',
          version: env.COMMIT_SHA ?? 'unknown',
        },
      }),
    });
    discardResponseBody(res);
    if (!res.ok) {
      console.warn(`[agent] PostHog capture of ${event} returned HTTP ${res.status}`);
    }
  } catch (error) {
    console.warn(
      `[agent] PostHog capture of ${event} failed:`,
      error instanceof Error ? error.name : 'unknown error',
    );
  }
}
