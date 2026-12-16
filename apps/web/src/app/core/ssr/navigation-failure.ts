/**
 * Server-only: record a failed navigation on the request context (AECI-2254).
 *
 * A resolver that rethrows an API 5xx (`fetchOrNull`) fails the router's navigation.
 * `@angular/ssr` then returns `null` from `AngularAppEngine.handle()`, the same value it
 * returns for a URL it has no route for. Without a signal the Worker cannot tell an
 * outage from a miss, and it answered both with a cacheable 404. This sets
 * `AeciRequestContext.navigationFailed` so `rendererNullResponse` (`server-runtime.ts`)
 * can answer the outage with a no-store 503 instead.
 *
 * Subscribing in an app initializer is early enough: the initial navigation starts after
 * the initializers run. A `NavigationCancel` (a guard returning `false`) is not a failure
 * and leaves the flag alone.
 */
import {
  type EnvironmentProviders,
  REQUEST_CONTEXT,
  inject,
  provideAppInitializer,
} from '@angular/core';
import { NavigationError, Router } from '@angular/router';

import type { AeciRequestContext } from '../../../server/request-context';

export function provideNavigationFailureFlag(): EnvironmentProviders {
  return provideAppInitializer(() => {
    const ctx = inject(REQUEST_CONTEXT, { optional: true }) as AeciRequestContext | null;
    if (!ctx) return;
    // The router lives as long as this render's platform, so the subscription ends with it.
    inject(Router).events.subscribe((event) => {
      if (event instanceof NavigationError) ctx.navigationFailed = true;
    });
  });
}
