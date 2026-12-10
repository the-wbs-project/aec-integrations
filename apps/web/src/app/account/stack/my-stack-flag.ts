import { InjectionToken, REQUEST_CONTEXT, inject } from '@angular/core';
import type { CanMatchFn } from '@angular/router';

/**
 * `MY_STACK_ON`: whether this tier has My stack switched on (AECI-2474,
 * `docs/MY_STACK_SPEC.md` §1).
 *
 * The switch is the wrangler var `MY_STACK_ENABLED`, set to the same value on both
 * Workers. This app reads the SSR Worker's copy and never asks the API:
 *
 *  - On the server, from `AeciRequestContext.myStackEnabled`, which the runtime sets
 *    from the env on every render.
 *  - In the browser, from `window.__AECI_MY_STACK__`, which the SSR Worker puts in the
 *    page head only when the switch is on (`my-stack-bootstrap-inject.ts`).
 *
 * Both default to off, so a render with no context, or a page without the script, hides
 * the feature. Off, `/account/stack` is the not-found page, no `aec-stack-*` host
 * renders, and `MyStackStore` sends no request. `MyStackStore` still treats an API `404`
 * as off, for the moment a deploy leaves the two Workers on different values.
 *
 * Imported only from lazy code: the initial bundle has no room (`angular.json`).
 */
export const MY_STACK_ON = new InjectionToken<boolean>('MY_STACK_ON', {
  providedIn: 'root',
  factory: () => {
    const ctx = inject(REQUEST_CONTEXT, { optional: true }) as {
      myStackEnabled?: unknown;
    } | null;
    if (ctx) return ctx.myStackEnabled === true;
    const g = globalThis as { __AECI_MY_STACK__?: { enabled?: unknown } | null };
    return g.__AECI_MY_STACK__?.enabled === true;
  },
});

/** `/account/stack` matches only while the switch is on. Off, the `**` route 404s it. */
export const myStackOnMatch: CanMatchFn = () => inject(MY_STACK_ON);
