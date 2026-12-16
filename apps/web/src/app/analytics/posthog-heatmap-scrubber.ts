/**
 * Keeps heatmaps and click capture off the two pages where My stack controls sit
 * (AECI-2550, `docs/ANALYTICS.md` §4 "My stack events and the page address", rule 5).
 *
 * A heatmap point is a click or mouse position on an address. It ignores `ph-no-capture`.
 * On `/products/<slug>` a point on "Add to my stack" would pair the reader with the
 * product, which the Privacy Policy rules out ("neither your list nor your group names
 * are sent to … our analytics provider"). So no heatmap point, dead click, rage click or
 * autocapture event from a product page or `/account/stack` reaches PostHog. Every other
 * page keeps them, as the project setting decides.
 *
 * Why this works, read from `posthog-js@1.393.0` (`src/heatmaps.ts`), not its docs:
 *  - Each point is buffered under `window.location.href` at the moment it is taken.
 *  - The buffer leaves the browser only as one `$$heatmap` event, through `capture()`,
 *    so `before_send` sees it. Its `$heatmap_data` is `{ [href]: points[] }`.
 *  - So this step drops each entry whose address is a private page, and the event when
 *    none is left. It also scrubs each kept address as the URL sanitizer scrubs
 *    `$current_url` (a `token`, a form answer, a product `return`), because the SDK does
 *    not.
 *  - `$dead_click` (`capture_dead_clicks`) is its own event, with the page in
 *    `$pathname`. It is dropped on a private page. The SDK's dead-click check also skips
 *    any element inside `.ph-no-capture` (`shouldCaptureDeadClick`), which every My stack
 *    control carries, so that is a second layer.
 *
 * Pure on purpose, so plain Vitest covers it without the SDK or a browser.
 */
import type { CaptureResult } from 'posthog-js';

import { withoutLocale } from './posthog-stack-scrubber';
import { stripSecretParams } from './posthog-url-sanitizer';

/** The event posthog-js sends heatmap points in. */
export const HEATMAP_EVENT = '$$heatmap';

/** Click events that name the page they were taken on. Each is dropped on a private page. */
const CLICK_EVENTS: ReadonlySet<string> = new Set(['$dead_click', '$rageclick', '$autocapture']);

/** The pages that hold a My stack control which could pair a reader with a product. */
const PRIVATE_PAGES: readonly RegExp[] = [/^\/products\/[^/]+\/?$/, /^\/account\/stack\/?$/];

/** True on a product page or the stack page. */
export function isHeatmapPrivatePage(pathname: string): boolean {
  const path = withoutLocale(pathname.split(/[?#]/, 1)[0] || '/');
  return PRIVATE_PAGES.some((pattern) => pattern.test(path));
}

/** The path of an absolute or root-relative URL, or `null` when it has none. */
function pathOfUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const rest = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  const path = rest.split(/[?#]/, 1)[0];
  if (path === '') return rest === url ? null : '/';
  return path.startsWith('/') ? path : null;
}

function scrubHeatmap(event: CaptureResult): CaptureResult | null {
  const data = event.properties?.['$heatmap_data'];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const kept: Record<string, unknown[]> = {};
  for (const [url, points] of Object.entries(data as Record<string, unknown>)) {
    const path = pathOfUrl(url);
    // No path, no proof it was a safe page.
    if (path === null || isHeatmapPrivatePage(path)) continue;
    const key = stripSecretParams(url);
    kept[key] = [...(kept[key] ?? []), ...(Array.isArray(points) ? points : [points])];
  }
  if (Object.keys(kept).length === 0) return null;
  event.properties['$heatmap_data'] = kept;
  return event;
}

/**
 * The `before_send` step. Passes every other event through. A `$$heatmap` event loses
 * its private-page entries, and is dropped when none is left. A dead click, rage click or
 * autocapture event from a private page is dropped, and so is one with no page to check.
 */
export function scrubPrivatePageCapture(event: CaptureResult | null): CaptureResult | null {
  if (!event || typeof event.event !== 'string') return event;
  if (event.event === HEATMAP_EVENT) return scrubHeatmap(event);
  if (!CLICK_EVENTS.has(event.event)) return event;
  const props = event.properties ?? {};
  const own = props['$pathname'];
  const pathname =
    typeof own === 'string'
      ? own
      : (pathOfUrl(props['$current_url']) ??
        (globalThis as { location?: Location }).location?.pathname);
  if (typeof pathname !== 'string') return null;
  return isHeatmapPrivatePage(pathname) ? null : event;
}
