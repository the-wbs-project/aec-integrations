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
 * ── MY STACK CONTROLS ON EVERY OTHER PAGE (AECI-2681) ─────────────────────
 * A browse page keeps its heatmap, but its group checkboxes and the "any" and "all"
 * radios are My stack controls. A point carries a position and no target, so the step
 * cannot tell from the event. {@link watchPrivatePointer} can: it hears each click and
 * mouse move on `window`, before posthog-js hears it on `document`, and remembers the
 * position when the target sits inside `ph-no-capture`. The step drops those points.
 * It stores positions in memory only and sends nothing.
 *
 * The step itself needs no SDK and no browser, so plain Vitest covers it.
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

/** The class every My stack control carries. */
const PRIVATE_SELECTOR = '.ph-no-capture';
/** posthog-js takes a mouse-move point this long after the mouse stops (`src/heatmaps.ts`). */
const MOUSE_MOVE_DELAY_MS = 500;
/** Far more than one 5-second heatmap flush can hold. */
const MAX_PRIVATE_POINTS = 1_000;

/** Positions taken on a private control, oldest first, as {@link pointKey} writes them. */
const privatePoints = new Set<string>();

function pointKey(x: number, y: number): string {
  return `${Math.round(x)},${Math.round(y)}`;
}

/** Remember a position both ways posthog-js may report it: on the page, and on the screen. */
function rememberPrivatePoint(win: Window, event: MouseEvent): void {
  const { clientX, clientY } = event;
  for (const key of [
    pointKey(clientX + win.scrollX, clientY + win.scrollY),
    pointKey(clientX, clientY),
  ]) {
    privatePoints.delete(key);
    privatePoints.add(key);
  }
  for (const oldest of privatePoints) {
    if (privatePoints.size <= MAX_PRIVATE_POINTS) break;
    privatePoints.delete(oldest);
  }
}

/**
 * Remember where the reader clicks or rests the mouse on a private control, so
 * {@link scrubPrivatePageCapture} can drop the heatmap points taken there. The target is
 * read as the event arrives, because a click can remove the control it lands on. A mouse
 * move is remembered after posthog-js's own delay, with the scroll position of that
 * moment. This timer is set first, so it also runs first. Returns the undo.
 */
export function watchPrivatePointer(win: Window): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isPrivate = (event: MouseEvent): boolean =>
    (event.target as Partial<Element> | null)?.closest?.(PRIVATE_SELECTOR) != null;
  const onClick = (event: MouseEvent): void => {
    if (isPrivate(event)) rememberPrivatePoint(win, event);
  };
  const onMouseMove = (event: MouseEvent): void => {
    clearTimeout(timer);
    if (!isPrivate(event)) return;
    timer = setTimeout(() => rememberPrivatePoint(win, event), MOUSE_MOVE_DELAY_MS);
  };
  const options = { capture: true, passive: true };
  win.addEventListener('click', onClick, options);
  win.addEventListener('mousemove', onMouseMove, options);
  return () => {
    clearTimeout(timer);
    privatePoints.clear();
    win.removeEventListener('click', onClick, options);
    win.removeEventListener('mousemove', onMouseMove, options);
  };
}

function isPrivatePoint(point: unknown): boolean {
  if (point === null || typeof point !== 'object') return false;
  const { x, y } = point as { x?: unknown; y?: unknown };
  return typeof x === 'number' && typeof y === 'number' && privatePoints.has(pointKey(x, y));
}

function scrubHeatmap(event: CaptureResult): CaptureResult | null {
  const data = event.properties?.['$heatmap_data'];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const kept: Record<string, unknown[]> = {};
  for (const [url, points] of Object.entries(data as Record<string, unknown>)) {
    const path = pathOfUrl(url);
    // No path, no proof it was a safe page.
    if (path === null || isHeatmapPrivatePage(path)) continue;
    const open = (Array.isArray(points) ? points : [points]).filter((p) => !isPrivatePoint(p));
    if (open.length === 0) continue;
    const key = stripSecretParams(url);
    kept[key] = [...(kept[key] ?? []), ...open];
  }
  if (Object.keys(kept).length === 0) return null;
  event.properties['$heatmap_data'] = kept;
  return event;
}

/**
 * The `before_send` step. Passes every other event through. A `$$heatmap` event loses
 * its private-page entries and every point taken on a private control
 * ({@link watchPrivatePointer}), and is dropped when none is left. A dead click, rage click or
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
