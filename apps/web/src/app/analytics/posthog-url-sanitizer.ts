/**
 * Strips bearer tokens out of the URLs `posthog-js` attaches to every event.
 *
 * Three pages take a per-recipient secret in the query string: `/unsubscribe?token=`
 * (mailing list, AECI-537), `/notifications/mute?token=` (digest mute, AECI-1204)
 * and `/claims/confirm?token=` (the single-use claim confirm link, AECI-1435). The SDK copies the address bar into `$current_url` on every event,
 * into `$referrer` on the next page, and into `$session_entry_url` on every
 * later event of the session. Without this, the token would sit in
 * PostHog where anyone with project read access could replay it.
 *
 * A second layer for form answers (AECI-1919). A form submitted natively before
 * hydration GETs the page with every Signal Forms field in the query string, as
 * `ng.form9.submitter_email=…`. Every form now declares `method` so that cannot
 * happen (DESIGN.md "Forms are inert before hydration"), and this hook drops any
 * `ng.form*` parameter that still arrives, from an old cached page or a new form
 * that slipped past the lint rule.
 *
 * Wired as the `before_send` hook in `createPostHogClient` (`posthog-client.ts`).
 * Pure on purpose, so plain Vitest covers it without the SDK or a browser.
 *
 * Rules:
 * - Only the `token` parameter and `ng.form*` parameters are removed. Every other
 *   parameter keeps its original spelling and order, and the `#fragment` is kept.
 * - A `return` or `next` value that is a bare product page becomes `/products/:slug`
 *   (AECI-2550): the signed-out "Add to my stack" sends one, through the sign-in
 *   dialog's `/auth/callback` or its no-script `/auth/login` link (AECI-2477).
 * - Absolute and relative URLs both work. Nothing is parsed with `new URL`, so
 *   a relative or malformed value is never rewritten into another shape.
 * - Never throws. A value that is not a string is returned untouched.
 */
import type { CaptureResult } from 'posthog-js';

/** The query parameter that carries a bearer token on our own pages. */
const SECRET_PARAM = 'token';

/** The name prefix Signal Forms gives every field (`ng.form9.email`), AECI-1919. */
const FORM_FIELD_PREFIX = 'ng.form';

/**
 * AECI-2428: parameters whose value is itself a same-site path, which can carry a
 * token one level down. The claim offer's sign-in round trip is
 * `/auth/login?return=%2Fclaims%2Foffer%3Ftoken%3D…`, and a first sign-in adds
 * `/welcome?next=…`. Their values are cleaned the same way.
 */
const NESTED_PATH_PARAM = /^(return|next)$/;

function isSecretKey(key: string): boolean {
  return key === SECRET_PARAM || key.toLowerCase().startsWith(FORM_FIELD_PREFIX);
}

/**
 * Event properties that hold a URL or path. The `$initial_*` keys are the
 * first-touch copies the SDK writes into `$set_once`. The `$session_entry_*` keys
 * are the session's first URL, which posthog-js (`getSessionProps`) copies onto
 * every event in the session.
 */
const URL_PROPERTIES = [
  '$current_url',
  '$referrer',
  '$pathname',
  '$initial_current_url',
  '$initial_referrer',
  '$initial_pathname',
  '$session_entry_url',
  '$session_entry_referrer',
  '$session_entry_pathname',
] as const;

function decodeKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    return rawKey;
  }
}

/**
 * AECI-2550: a return path that is a bare product page. The signed-out "Add to my stack"
 * sends one (`stack-save-button.ts`): the sign-in dialog's methods come back through
 * `/auth/callback?return=/products/<slug>` (AECI-2477), and its no-script link and the
 * product page's "Sign in again" (AECI-2551) go to `/auth/login?return=/products/<slug>`.
 * Either page view would name the product the reader is about to save. The header
 * "Sign in" on a product page sends the same value and is reduced too. The review
 * button returns to `/products/<slug>/review` and is left alone.
 */
const BARE_PRODUCT_PATH = /^\/products\/[^/?#]+\/?$/;

/** The template a bare product return path is reported as. */
export const PRODUCT_ROUTE_TEMPLATE = '/products/:slug';

/** A `return` or `next` pair with the token stripped from the path it holds, and a bare
 *  product path reduced to its template, or the pair unchanged. */
function cleanNestedPair(pair: string, key: string): string {
  const eq = pair.indexOf('=');
  if (eq === -1 || !NESTED_PATH_PARAM.test(key)) return pair;
  try {
    const value = decodeURIComponent(pair.slice(eq + 1));
    const stripped = stripSecretParams(value);
    const cleaned = BARE_PRODUCT_PATH.test(stripped) ? PRODUCT_ROUTE_TEMPLATE : stripped;
    return cleaned === value ? pair : `${pair.slice(0, eq)}=${encodeURIComponent(cleaned)}`;
  } catch {
    return pair;
  }
}

/**
 * Returns `url` with every `token` and `ng.form*` query parameter removed, also from
 * the path a `return` or `next` parameter holds. Returns the input unchanged when it
 * has no query or no such parameter.
 */
export function stripSecretParams(url: string): string {
  const hashAt = url.indexOf('#');
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : url.slice(hashAt);

  const queryAt = beforeHash.indexOf('?');
  if (queryAt === -1) return url;

  const base = beforeHash.slice(0, queryAt);
  const pairs = beforeHash.slice(queryAt + 1).split('&');
  const kept = pairs.flatMap((pair) => {
    const eq = pair.indexOf('=');
    const key = decodeKey(eq === -1 ? pair : pair.slice(0, eq));
    return isSecretKey(key) ? [] : [cleanNestedPair(pair, key)];
  });

  if (kept.join('&') === pairs.join('&')) return url;
  const query = kept.join('&');
  return `${base}${query ? `?${query}` : ''}${hash}`;
}

function sanitizeBag(bag: Record<string, unknown> | undefined): void {
  if (!bag) return;
  for (const key of URL_PROPERTIES) {
    const value = bag[key];
    if (typeof value === 'string') bag[key] = stripSecretParams(value);
  }
}

/**
 * The `before_send` hook. Scrubs the URL properties on the event and on its
 * `$set` / `$set_once` person bags. A `null` (an event an earlier hook dropped)
 * passes through.
 */
export function sanitizePostHogEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event) return event;
  sanitizeBag(event.properties);
  sanitizeBag(event.$set);
  sanitizeBag(event.$set_once);
  return event;
}
