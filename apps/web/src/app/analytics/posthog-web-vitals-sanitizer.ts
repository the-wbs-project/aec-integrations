/**
 * Allowlist for `$web_vitals` attribution (AECI-2502).
 *
 * `$web_vitals` runs for every visitor, before consent and under DNT/GPC. The
 * privacy policy promises that this operational telemetry carries no
 * identifiers. Web-vitals attribution can break that promise in three ways:
 *
 *   1. Element selectors (`largestShiftTarget`, `interactionTarget`, `target`)
 *      are built from the element's `id`. Some ids embed data, for example the
 *      vendor seat buttons `vendor-seat-remove-start-<user_id>`.
 *   2. URL fields (`url`, `navigationEntry.name`, resource entries) carry the
 *      full address, query string included.
 *   3. Raw performance entries (`entries`, `lcpEntry`, `longAnimationFrameEntries`
 *      and the like) serialize the element id, URLs and script sources.
 *
 * So this keeps a fixed list of timing numbers and enums, cleans the selectors,
 * and drops every other field. A selector that points into a private region
 * (`ph-no-capture`, every My stack control) is dropped whole (AECI-2550). A field the web-vitals library adds later is
 * dropped until someone adds it here on purpose.
 */
import type { CaptureResult } from 'posthog-js';

import { stripSecretParams } from './posthog-url-sanitizer';

const METRIC_EVENT_KEY = /^\$web_vitals_[A-Z]+_event$/;

/** Timing and score numbers from the web-vitals attribution build. */
const NUMBER_FIELDS = [
  'timeToFirstByte',
  'firstByteToFCP',
  'resourceLoadDelay',
  'resourceLoadDuration',
  'elementRenderDelay',
  'largestShiftTime',
  'largestShiftValue',
  'interactionTime',
  'inputDelay',
  'processingDuration',
  'presentationDelay',
  'nextPaintTime',
  'totalScriptDuration',
  'totalStyleAndLayoutDuration',
  'totalPaintDuration',
  'totalUnattributedDuration',
] as const;

const ENUM_FIELDS: Record<string, readonly string[]> = {
  loadState: ['loading', 'dom-interactive', 'dom-content-loaded', 'complete'],
  interactionType: ['pointer', 'keyboard'],
};

const SELECTOR_FIELDS = ['largestShiftTarget', 'interactionTarget', 'target'] as const;

/** An id we keep: letters and hyphens only, so no ids, slugs with numbers, or emails. */
const SAFE_ID = /^[A-Za-z][A-Za-z-]*$/;
/** A class token we keep. Rejects anything with `@` or other unusual characters. */
const SAFE_CLASS = /^[A-Za-z0-9_:()/[\].%-]+$/;
const SAFE_TAG = /^[A-Za-z][A-Za-z0-9-]*$/;
const MAX_SELECTOR_LENGTH = 200;

/**
 * Cleans one web-vitals selector. The library joins `#id` or `tag.class.class`
 * segments with `>`. An unsafe id is replaced by `[id]`. Unsafe class tokens
 * are removed one by one. A segment that is not of that shape is dropped.
 */
export function sanitizeSelector(selector: string): string {
  const segments = selector.split('>').flatMap((segment) => {
    const hashAt = segment.indexOf('#');
    if (hashAt !== -1) {
      // web-vitals writes `#id` alone for an element with an id; older builds
      // wrote `tag#id`. An unsafe id becomes `[id]`, so the path keeps its shape.
      const tag = segment.slice(0, hashAt);
      const id = segment.slice(hashAt + 1);
      if (tag !== '' && !SAFE_TAG.test(tag)) return [];
      return [SAFE_ID.test(id) ? `${tag}#${id}` : `${tag}[id]`];
    }
    const [tag, ...classes] = segment.split('.');
    if (!SAFE_TAG.test(tag)) return [];
    const kept = classes.filter((c) => SAFE_CLASS.test(c));
    return [[tag, ...kept].join('.')];
  });
  return segments.join('>').slice(0, MAX_SELECTOR_LENGTH);
}

/**
 * The class that marks a private region (AECI-2550). PostHog's own autocapture and
 * replay already skip an element inside it. Every My stack control and the whole
 * `/account/stack` page carry it.
 */
export const PRIVATE_CLASS = 'ph-no-capture';

/** The minimal DOM surface {@link isPrivateSelector} reads, so plain Vitest can fake it. */
export interface SelectorRoot {
  querySelectorAll(selector: string): ArrayLike<{ closest(selector: string): unknown }>;
}

/**
 * Rebuilds a web-vitals selector with every id and class escaped, so a Tailwind class
 * such as `aria-pressed:bg-(--x)` does not make `querySelectorAll` throw. `null` when a
 * segment is not of the `#id` or `tag.class.class` shape.
 */
function escapedSelector(selector: string): string | null {
  const escape = (value: string): string => {
    const native = (globalThis as { CSS?: { escape?(v: string): string } }).CSS?.escape;
    if (native) return native(value);
    const body = value.replace(/[^A-Za-z0-9_-]/g, (ch) => `\\${ch}`);
    return /^\d/.test(body) ? `\\3${body[0]} ${body.slice(1)}` : body;
  };
  const parts: string[] = [];
  for (const segment of selector.split('>')) {
    if (segment.startsWith('#')) {
      parts.push(`#${escape(segment.slice(1))}`);
      continue;
    }
    const [tag, ...classes] = segment.split('.');
    if (!SAFE_TAG.test(tag)) return null;
    parts.push(tag + classes.map((c) => `.${escape(c)}`).join(''));
  }
  return parts.join('>');
}

/**
 * True when a web-vitals selector points into a private region: an INP target that is
 * the "Add to my stack" toggle on `/products/<slug>`, for example, would pair the reader
 * with that product (AECI-2550). It checks the text first (the class or an `aec-stack-`
 * element in the path), then the live page: any element the selector matches that sits
 * inside the private class. A selector that matches several elements is private when
 * any of them is, so a bare `span` on a page with a stack control is dropped too.
 */
export function isPrivateSelector(
  selector: string,
  root: SelectorRoot | undefined = (globalThis as { document?: SelectorRoot }).document,
): boolean {
  if (selector.includes(PRIVATE_CLASS) || /(^|>)aec-stack-/.test(selector)) return true;
  if (!root) return false;
  const escaped = escapedSelector(selector);
  if (!escaped) return false;
  try {
    return Array.from(root.querySelectorAll(escaped)).some(
      (el) => el.closest(`.${PRIVATE_CLASS}`) !== null,
    );
  } catch {
    return false;
  }
}

function sanitizeAttribution(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const source = raw as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const key of NUMBER_FIELDS) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
  }
  for (const [key, allowed] of Object.entries(ENUM_FIELDS)) {
    const value = source[key];
    if (typeof value === 'string' && allowed.includes(value)) clean[key] = value;
  }
  for (const key of SELECTOR_FIELDS) {
    const value = source[key];
    // AECI-2550: a target inside a private region is left out, not cleaned.
    if (typeof value === 'string' && !isPrivateSelector(value)) {
      clean[key] = sanitizeSelector(value);
    }
  }
  return clean;
}

/**
 * Keeps the metric's own scalar fields (`name`, `value`, `delta`, `rating`, `id`,
 * `navigationType`, `timestamp`, the PostHog-added `$current_url` /
 * `$session_id` / `$window_id`, the URL with secret params stripped), replaces `attribution` with the allowlisted copy,
 * and drops `entries` and any other object-valued field.
 */
function sanitizeMetric(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === 'attribution') {
      const attribution = sanitizeAttribution(value);
      if (attribution) clean['attribution'] = attribution;
    } else if (key === '$current_url' && typeof value === 'string') {
      clean[key] = stripSecretParams(value);
    } else if (value === null || typeof value !== 'object') {
      clean[key] = value;
    }
  }
  return clean;
}

/** `before_send` step: cleans every `$web_vitals_<METRIC>_event` on a `$web_vitals` event. */
export function sanitizeWebVitalsEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event || event.event !== '$web_vitals' || !event.properties) return event;
  for (const key of Object.keys(event.properties)) {
    if (METRIC_EVENT_KEY.test(key)) event.properties[key] = sanitizeMetric(event.properties[key]);
  }
  return event;
}
