/**
 * AECI-1996 / AECI-2092: the pure half of the shared outside-host guard.
 *
 * `fixtures.ts` installs the guard on every browser context the suite opens. This
 * file holds the decisions it makes, with no Playwright runtime, so
 * `outside-hosts.unit.spec.ts` can pin them in the plain Vitest runner.
 *
 * The rule, in three parts:
 *   1. A request to the stack under test passes. That is the configured base URL's
 *      origin plus the loopback hosts (`localhost`, `127.0.0.1`, `[::1]`).
 *   2. A request to a PostHog host is answered here with an empty payload. Nothing
 *      reaches PostHog, and the request is kept so the test can check it carried no
 *      value the test typed.
 *   3. Every other `http(s)` request is aborted.
 *
 * A spec's own `page.route()` runs before the guard, because page routes take
 * precedence over context routes. So a spec that stubs Algolia or a logo host keeps
 * doing so. A spec's catch-all must call `route.fallback()` for anything it does not
 * own, so off-stack requests still reach this guard.
 */
import { gunzipSync } from 'node:zlib';

/** Loopback hostnames, as `URL.hostname` reports them. */
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** PostHog's hosts: `us.i.posthog.com`, `us-assets.i.posthog.com` and the like. */
export function isPostHogHost(hostname: string): boolean {
  return hostname === 'posthog.com' || hostname.endsWith('.posthog.com');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A pattern matching every `http(s)` URL that is not on the stack under test.
 *
 * It is a RegExp rather than a predicate on purpose. Playwright hands a RegExp to the
 * browser, so a request to the stack is never paused for a round trip to the test
 * process. A predicate would pause every request.
 */
export function outsideOriginPattern(baseURL: string | undefined): RegExp {
  const hosts = new Set(LOOPBACK_HOSTS);
  if (baseURL) hosts.add(new URL(baseURL).hostname);
  const local = [...hosts].map(escapeRegExp).join('|');
  return new RegExp(`^https?://(?!(?:${local})(?::\\d+)?(?:[/?#]|$))`, 'i');
}

/**
 * An empty answer for each PostHog endpoint the client calls. `remoteConfig` fills the
 * project config (`/array/<key>/config`), for a spec that needs a project setting on,
 * such as `heatmaps` (AECI-2550). It is empty by default.
 */
export function postHogAnswer(
  url: URL,
  remoteConfig: Readonly<Record<string, unknown>> = {},
): { contentType: string; body: string } {
  if (url.pathname.endsWith('.js')) return { contentType: 'application/javascript', body: '' };
  if (url.pathname.includes('/flags') || url.pathname.includes('/decide')) {
    return {
      contentType: 'application/json',
      body: JSON.stringify({
        featureFlags: {},
        featureFlagPayloads: {},
        errorsWhileComputingFlags: false,
      }),
    };
  }
  if (url.pathname.includes('/config')) {
    return { contentType: 'application/json', body: JSON.stringify(remoteConfig) };
  }
  return { contentType: 'application/json', body: JSON.stringify({ status: 1 }) };
}

/**
 * Everything a PostHog request could carry, decoded as far as the client encodes it:
 * the URL raw and unescaped, the raw body, a gzip body, and a base64 `data=` field.
 */
export function postHogRequestText(url: string, body: Buffer | null): string {
  const parts = [url];
  try {
    parts.push(decodeURIComponent(url));
  } catch {
    // A malformed escape: the raw URL is already in.
  }
  if (body) {
    const raw = body.toString('utf8');
    parts.push(raw);
    try {
      parts.push(gunzipSync(body).toString('utf8'));
    } catch {
      // Not gzip.
    }
    const data = new URLSearchParams(raw).get('data');
    if (data) parts.push(Buffer.from(data, 'base64').toString('utf8'));
  }
  return parts.join('\n');
}

/**
 * Whether a typed value is specific enough to look for. A short value or a short
 * run of digits turns up by chance in a PostHog URL, a session id or a timestamp,
 * so looking for it would fail a test at random.
 */
export function isCheckedValue(value: string): boolean {
  const text = value.trim();
  if (text.length < 4) return false;
  if (/^[\d\s.,:+-]+$/.test(text)) return text.replace(/\D/g, '').length >= 8;
  return true;
}

/** Each typed value found in a PostHog request, as `"<value>" in <request line>`. */
export function findLeaks(
  typed: Iterable<string>,
  requests: readonly { line: string; text: string }[],
): string[] {
  const leaks: string[] = [];
  for (const raw of new Set(typed)) {
    if (!isCheckedValue(raw)) continue;
    const value = raw.trim();
    for (const request of requests) {
      if (request.text.includes(value)) leaks.push(`"${value}" in ${request.line}`);
    }
  }
  return leaks;
}

/** The page-side binding the typed-value recorder reports through. */
export const TYPED_BINDING = '__aeciE2eTyped';

/**
 * Runs in every page before its own scripts (`addInitScript`). It reports the value
 * of a text field each time a trusted `input` or `change` event fires on it, keyed by
 * a per-document element id. The test process keeps the latest value per element, so
 * a value typed one key at a time is checked whole, never by its short prefixes.
 *
 * Trusted events only: Playwright's `fill`, `type` and `press` are trusted, and an
 * app that sets a value and dispatches its own event is not the test typing.
 */
export function recordTypedValues(binding: string): void {
  const doc = Math.random().toString(36).slice(2);
  const ids = new WeakMap<Element, string>();
  let next = 0;
  const textTypes = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);
  const report = (event: Event): void => {
    if (!event.isTrusted) return;
    const target = event.composedPath()[0];
    let value: string;
    if (target instanceof HTMLTextAreaElement) value = target.value;
    else if (target instanceof HTMLInputElement && textTypes.has(target.type)) value = target.value;
    else if (target instanceof HTMLElement && target.isContentEditable) value = target.innerText;
    else return;
    let id = ids.get(target);
    if (!id) {
      id = `${doc}:${next++}`;
      ids.set(target, id);
    }
    const send = (window as unknown as Record<string, unknown>)[binding];
    if (typeof send === 'function') {
      void (send as (id: string, value: string) => Promise<void>)(id, value).catch(() => {});
    }
  };
  window.addEventListener('input', report, true);
  window.addEventListener('change', report, true);
}

/** One event as posthog-js sends it. */
export interface PostHogEvent {
  readonly event: string;
  readonly properties?: Record<string, unknown>;
  readonly $set?: Record<string, unknown>;
  readonly $set_once?: Record<string, unknown>;
}

function isEvent(value: unknown): value is PostHogEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { event?: unknown }).event === 'string'
  );
}

/**
 * AECI-2550: the events inside one request's decoded text (`postHogRequestText`). The
 * client sends a JSON array, a `{ batch: [...] }` object or one event, raw, gzipped or
 * base64. Each line of the text is tried, and a line that is not JSON is skipped.
 */
export function postHogEvents(text: string): PostHogEvent[] {
  const events: PostHogEvent[] = [];
  for (const line of text.split('\n')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { batch?: unknown } | null)?.batch)
        ? (parsed as { batch: unknown[] }).batch
        : [parsed];
    events.push(...list.filter(isEvent));
  }
  return events;
}
