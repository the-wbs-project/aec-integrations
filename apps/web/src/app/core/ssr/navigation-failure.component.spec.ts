/**
 * Tests for `provideNavigationFailureFlag` (AECI-2254). Named `.component.spec.ts` so
 * it runs under `ng test`: it needs a real `Router` and Angular DI.
 *
 * The chain under test: a resolver rethrows an API 500 (as `fetchOrNull` does), the
 * navigation fails, and the request context records it. `rendererNullResponse` in
 * `server-runtime.ts` turns that flag into a 503 (covered in `server.spec.ts`).
 */
import { Component, REQUEST_CONTEXT } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, describe, expect, it } from 'vitest';

import { ServerApiError } from '../../../server-api-client';
import { createRequestContext, type AeciRequestContext } from '../../../server/request-context';
import { provideNavigationFailureFlag } from './navigation-failure';

@Component({ template: '' })
class Page {}

function setup(ctx: AeciRequestContext | null): Router {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        {
          path: 'broken',
          component: Page,
          resolve: {
            data: () => {
              throw new ServerApiError({
                status: 500,
                code: 'INTERNAL_ERROR',
                message: 'D1 DB is overloaded',
              });
            },
          },
        },
        { path: 'blocked', component: Page, canActivate: [() => false] },
        { path: 'ok', component: Page },
      ]),
      { provide: REQUEST_CONTEXT, useValue: ctx },
      provideNavigationFailureFlag(),
    ],
  });
  return TestBed.inject(Router);
}

function freshCtx(): AeciRequestContext {
  return createRequestContext({ request: () => Promise.reject(new Error('unused')) } as never);
}

describe('provideNavigationFailureFlag', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('sets navigationFailed when a resolver rethrows an API 500', async () => {
    const ctx = freshCtx();
    const router = setup(ctx);
    await expect(router.navigateByUrl('/broken')).rejects.toBeInstanceOf(ServerApiError);
    expect(ctx.navigationFailed).toBe(true);
  });

  it('leaves the flag clear on a successful navigation', async () => {
    const ctx = freshCtx();
    const router = setup(ctx);
    await expect(router.navigateByUrl('/ok')).resolves.toBe(true);
    expect(ctx.navigationFailed).toBe(false);
  });

  it('leaves the flag clear when a guard cancels the navigation', async () => {
    const ctx = freshCtx();
    const router = setup(ctx);
    await expect(router.navigateByUrl('/blocked')).resolves.toBe(false);
    expect(ctx.navigationFailed).toBe(false);
  });

  it('is a no-op without a request context (browser, or a non-Server render mode)', async () => {
    const router = setup(null);
    await expect(router.navigateByUrl('/broken')).rejects.toBeInstanceOf(ServerApiError);
  });
});
