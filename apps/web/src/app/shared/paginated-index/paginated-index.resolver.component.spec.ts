import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { PLATFORM_ID, TransferState, makeStateKey, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRouteSnapshot,
  Router,
  type RouterStateSnapshot,
  convertToParamMap,
} from '@angular/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { apiStateKey } from '../../core/server-api-interceptor';

import { createPaginatedIndexResolver } from './paginated-index.resolver';
import type { PaginatedIndexRequestConfig } from './paginated-index-request';

/**
 * AECI-2504: the browser half of the listing resolver. A client navigation to a
 * listing stores page 1 in `TransferState` before the route activates, so the
 * component's first render has its rows and the page swaps in at full height.
 */

const CONFIG: PaginatedIndexRequestConfig = {
  apiPath: '/api/things',
  validSorts: new Set(['name']),
  defaultSort: 'name',
  passthroughParams: ['category_id'],
};
const LINE = '/api/things?page=1&perPage=24&sort=name&category_id=c1';
const BODY = { data: [{ id: 'a' }], pagination: { page: 1, perPage: 24, total: 1 } };
const STATE = {} as RouterStateSnapshot;

const navigation = signal<{ trigger: string } | null>(null);

function route(query: Record<string, string>): ActivatedRouteSnapshot {
  return { queryParamMap: convertToParamMap(query) } as unknown as ActivatedRouteSnapshot;
}

function run(): Promise<unknown> {
  const resolver = createPaginatedIndexResolver(CONFIG);
  return TestBed.runInInjectionContext(
    () => resolver(route({ category_id: 'c1' }), STATE) as Promise<unknown>,
  );
}

function stored(): unknown {
  return TestBed.inject(TransferState).get(makeStateKey<unknown>(apiStateKey(LINE)), null);
}

beforeEach(() => {
  navigation.set({ trigger: 'imperative' });
  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: PLATFORM_ID, useValue: 'browser' },
      { provide: Router, useValue: { currentNavigation: navigation } },
    ],
  });
});

afterEach(() => TestBed.inject(HttpTestingController).verify());

describe('createPaginatedIndexResolver in the browser (AECI-2504)', () => {
  it('fetches page 1 and stores it under the key the component reads', async () => {
    const result = run();
    // The request is made after one microtask; flush once it is out.
    await Promise.resolve();
    TestBed.inject(HttpTestingController).expectOne(LINE).flush(BODY);
    await expect(result).resolves.toBe(true);
    expect(stored()).toEqual(BODY);
  });

  it('makes no request when the page is already stored (hydration)', async () => {
    TestBed.inject(TransferState).set(makeStateKey<unknown>(apiStateKey(LINE)), BODY);
    await expect(run()).resolves.toBe(true);
    TestBed.inject(HttpTestingController).expectNone(LINE);
  });

  it('makes no request on Back or Forward, where the history store restores', async () => {
    navigation.set({ trigger: 'popstate' });
    await expect(run()).resolves.toBe(true);
    TestBed.inject(HttpTestingController).expectNone(LINE);
    expect(stored()).toBeNull();
  });

  it('stores nothing when a newer navigation replaced this one while it fetched', async () => {
    const result = run();
    await Promise.resolve();
    // The reader clicked elsewhere: this listing never renders, so no request
    // would spend the entry and a later visit would get this older page.
    navigation.set({ trigger: 'imperative' });
    TestBed.inject(HttpTestingController).expectOne(LINE).flush(BODY);
    await expect(result).resolves.toBe(true);
    expect(stored()).toBeNull();
  });

  it('fails open: an error stores nothing and the route still resolves', async () => {
    const result = run();
    await Promise.resolve();
    TestBed.inject(HttpTestingController)
      .expectOne(LINE)
      .flush('down', { status: 503, statusText: 'Service Unavailable' });
    await expect(result).resolves.toBe(true);
    expect(stored()).toBeNull();
  });
});
