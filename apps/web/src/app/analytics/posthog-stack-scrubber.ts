/**
 * Keeps a reader's My stack out of PostHog (AECI-2550, `docs/MY_STACK_SPEC.md` §4.4).
 *
 * The Privacy Policy says "neither your list nor your group names are sent to our search
 * provider or our analytics provider". A `stack_*` event carries counts only, but the SDK
 * adds the page address to every event. A save on `/products/revit` therefore told PostHog
 * "this person saved Revit". Scrubbing the address is not enough on that page. The
 * `$pageview` and `product_viewed` a second earlier name the product, and `$pageview_id`,
 * `$session_id` and the timestamp join the two. So a stack event is sent only from a page
 * that shows no single product: the allowlist below. Everywhere else it is dropped.
 *
 * Two layers use this file, so neither can be skipped by accident:
 *  - `Analytics.captureStack` does not hand a stack event to the SDK off the allowlist.
 *  - `scrubStackEvent` runs in `before_send` (`posthog-sdk.ts`). It drops any `stack_*`
 *    event off the allowlist, whoever captured it, and rewrites the URL properties of the
 *    rest to their route template.
 *
 * The stack page itself follows one more rule (AECI-2681). `/account/stack` is private to
 * the reader, and "View my stack" opens it from the product just saved. So no event sent
 * from it, the page view included, names the page before it or the session's first page.
 *
 * Pure on purpose, so plain Vitest covers it without the SDK or a browser.
 */
import type { CaptureResult } from 'posthog-js';

/** Every My stack event name starts with this. A new one must too (the guard spec). */
export const STACK_EVENT_PREFIX = 'stack_';

/** True for a My stack event name. */
export function isStackEvent(name: string): boolean {
  return name.startsWith(STACK_EVENT_PREFIX);
}

/** The taxonomy browse pages that carry "Works with my stack" (AECI-2219). */
const TAXONOMY_KINDS = ['categories', 'audiences', 'phases', 'trades'] as const;

/**
 * The pages a My stack event may be sent from, with the template each reports. None of
 * them shows one product: the stack page and the account page (the totals control), and
 * the browse lists with the filter. A product page, a pair page, a vendor page, the review
 * form and every page not listed here send no stack event.
 */
const ALLOWED: readonly { readonly pattern: RegExp; readonly template: string | null }[] = [
  { pattern: /^\/account\/stack\/?$/, template: null },
  { pattern: /^\/account\/?$/, template: null },
  { pattern: /^\/products\/?$/, template: null },
  ...TAXONOMY_KINDS.map((kind) => ({
    pattern: new RegExp(`^/${kind}/[^/]+/?$`),
    template: `/${kind}/:slug`,
  })),
];

/** Strips an optional locale prefix such as `/fr-CA`, should one ever ship. */
export function withoutLocale(pathname: string): string {
  const match = /^\/[a-z]{2}(?:-[A-Z]{2})?(\/.*)$/.exec(pathname);
  return match ? match[1] : pathname;
}

function allowedEntry(pathname: string) {
  const path = withoutLocale(pathname.split(/[?#]/, 1)[0] || '/');
  return ALLOWED.find((entry) => entry.pattern.test(path));
}

/** True when a My stack event may be sent from `pathname`. */
export function isStackEventPath(pathname: string): boolean {
  return allowedEntry(pathname) !== undefined;
}

/**
 * The route template a stack event reports for `pathname`: `/categories/:slug` for a
 * taxonomy page, the path itself for a fixed one. `null` off the allowlist.
 */
export function stackRouteTemplate(pathname: string): string | null {
  const entry = allowedEntry(pathname);
  if (!entry) return null;
  const path = withoutLocale(pathname.split(/[?#]/, 1)[0] || '/');
  return entry.template ?? path.replace(/\/$/, '');
}

/** The stack page. Every event sent from it loses the properties below (AECI-2681). */
const STACK_PAGE = /^\/account\/stack\/?$/;

/** Properties a stack event, or any event from the stack page, never carries: where the reader came from or entered. */
function isDroppedKey(key: string): boolean {
  return (
    key === '$referrer' ||
    key === '$referring_domain' ||
    key.startsWith('$session_entry_') ||
    key.startsWith('$prev_pageview_') ||
    key.startsWith('$initial_')
  );
}

function originOf(url: unknown): string {
  if (typeof url !== 'string') return '';
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(url);
  return match ? match[0] : '';
}

function scrubBag(bag: Record<string, unknown> | undefined, template: string | null): void {
  if (!bag) return;
  for (const key of Object.keys(bag)) {
    if (isDroppedKey(key)) delete bag[key];
  }
  if (template === null) return;
  if ('$current_url' in bag) bag['$current_url'] = `${originOf(bag['$current_url'])}${template}`;
  if ('$pathname' in bag) bag['$pathname'] = template;
}

/**
 * Each `$web_vitals` metric holds its own `$current_url`: the page it was measured on. The
 * event leaves seconds later, so a metric of the product page rides on the stack page's
 * event. The numbers stay and the address goes. The event still has its own.
 */
function scrubMetricPages(bag: Record<string, unknown> | undefined): void {
  for (const value of Object.values(bag ?? {})) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      delete (value as Record<string, unknown>)['$current_url'];
    }
  }
}

/**
 * The `before_send` step. Passes every other event through, less the previous-page
 * properties when it was sent from the stack page. A `stack_*` event sent from
 * a page off the allowlist is dropped (`null`). The rest keep their own properties, with
 * `$current_url` and `$pathname` reduced to the route template, no query string, and no
 * referrer, session-entry, previous-page or first-touch URL.
 *
 * The page is read from the event's own `$pathname`, then from the browser's address.
 * With neither, the event is dropped: no page, no proof it was a safe one.
 */
export function scrubStackEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event || typeof event.event !== 'string') return event;
  const props = event.properties ?? {};
  const own = props['$pathname'];
  const pathname =
    typeof own === 'string' ? own : (globalThis as { location?: Location }).location?.pathname;
  if (!isStackEvent(event.event)) {
    if (typeof pathname === 'string' && STACK_PAGE.test(withoutLocale(pathname))) {
      for (const bag of [event.properties, event.$set, event.$set_once]) scrubBag(bag, null);
      if (event.event === '$web_vitals') scrubMetricPages(event.properties);
    }
    return event;
  }
  if (typeof pathname !== 'string') return null;
  const template = stackRouteTemplate(pathname);
  if (template === null) return null;
  scrubBag(event.properties, template);
  scrubBag(event.$set, null);
  scrubBag(event.$set_once, null);
  return event;
}
