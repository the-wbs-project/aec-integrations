/**
 * AECI-2465 — a route resolver whose code loads with the route, not with the app.
 *
 * `app.routes.ts` is eager, so every resolver it imports statically lands in the
 * initial bundle, with all of its helpers (detail-resolver scaffold, slug
 * redirects, pair and hub grouping, taxonomy configs). Wrapping the resolver in a
 * dynamic `import()` moves that code into a lazy chunk fetched on the first
 * navigation that needs it.
 *
 * Behaviour is the resolver's own:
 * - The injector is captured before the import, and the resolver runs inside it,
 *   so its `inject()` calls see the same route environment injector the router
 *   would have given it (the AECI-1689 legal resolver pattern).
 * - The result is returned as an observable that emits what the resolver emits.
 *   The router takes the first value, so an Observable, Promise or plain value
 *   (including a `RedirectCommand`) reaches it unchanged. An Observable that
 *   completes empty still completes empty, which cancels the navigation as before.
 *
 * Keep the module the loader imports free of the route component: the component
 * chunk is lazy already, and importing it here would pull it into this one.
 */
import { Injector, inject, runInInjectionContext } from '@angular/core';
import type { RedirectCommand, ResolveFn } from '@angular/router';
import { from, isObservable, switchMap, type Observable } from 'rxjs';

export function lazyResolver<T>(load: () => Promise<ResolveFn<T>>): ResolveFn<T> {
  return (route, state) => {
    const injector = inject(Injector);
    return from(load()).pipe(
      switchMap((resolver): Observable<T | RedirectCommand> => {
        const result = runInInjectionContext(injector, () => resolver(route, state));
        return isObservable(result) ? result : from(Promise.resolve(result));
      }),
    );
  };
}
