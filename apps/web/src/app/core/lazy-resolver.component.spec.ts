/**
 * `lazyResolver` (AECI-2465). Named `.component.spec.ts` so it runs under `ng test`:
 * it needs Angular's `inject()` and `TestBed` to prove the wrapped resolver still
 * runs in the route's injector after the dynamic import resolves.
 */
import { InjectionToken, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRouteSnapshot,
  RedirectCommand,
  type ResolveFn,
  RouterStateSnapshot,
  UrlTree,
} from '@angular/router';
import { EMPTY, firstValueFrom, isObservable, of, toArray, type Observable } from 'rxjs';
import { describe, expect, it } from 'vitest';

import { lazyResolver } from './lazy-resolver';

const GREETING = new InjectionToken<string>('greeting');

const ROUTE = {} as ActivatedRouteSnapshot;
const STATE = { url: '/products/widget' } as RouterStateSnapshot;

function run<T>(resolver: ResolveFn<T>): Observable<T | RedirectCommand> {
  TestBed.configureTestingModule({ providers: [{ provide: GREETING, useValue: 'hello' }] });
  const result = TestBed.runInInjectionContext(() => resolver(ROUTE, STATE));
  expect(isObservable(result)).toBe(true);
  return result as Observable<T | RedirectCommand>;
}

describe('lazyResolver', () => {
  it('runs the loaded resolver in the caller injector, after the import resolves', async () => {
    const resolver = lazyResolver(async () => {
      await Promise.resolve();
      const loaded: ResolveFn<string> = async (route, state) => {
        expect(route).toBe(ROUTE);
        expect(state).toBe(STATE);
        const greeting = inject(GREETING);
        await Promise.resolve();
        return `${greeting} ${state.url}`;
      };
      return loaded;
    });

    await expect(firstValueFrom(run(resolver))).resolves.toBe('hello /products/widget');
  });

  it('passes a plain value through', async () => {
    const resolver = lazyResolver(async () => (() => 42) as ResolveFn<number>);
    await expect(firstValueFrom(run(resolver))).resolves.toBe(42);
  });

  it('passes every value of an observable resolver through', async () => {
    const resolver = lazyResolver(async () => (() => of('a', 'b')) as ResolveFn<string>);
    await expect(firstValueFrom(run(resolver).pipe(toArray()))).resolves.toEqual(['a', 'b']);
  });

  it('passes a RedirectCommand through for the router to act on', async () => {
    const redirect = new RedirectCommand(new UrlTree());
    const resolver = lazyResolver(async () => (() => redirect) as ResolveFn<string | null>);
    await expect(firstValueFrom(run(resolver))).resolves.toBe(redirect);
  });

  it('completes empty when the resolver completes empty, so the router still cancels', async () => {
    const resolver = lazyResolver(async () => (() => EMPTY) as ResolveFn<string>);
    await expect(firstValueFrom(run(resolver).pipe(toArray()))).resolves.toEqual([]);
  });

  it('surfaces a resolver error as an observable error', async () => {
    const resolver = lazyResolver(
      async () =>
        (async () => {
          throw new Error('boom');
        }) as ResolveFn<string>,
    );
    await expect(firstValueFrom(run(resolver))).rejects.toThrow('boom');
  });
});
