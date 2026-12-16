/**
 * AECI-2474: `MY_STACK_ON`, the tier's My stack switch as the app sees it.
 *
 * On the server it comes from the request context the runtime builds from the env. In
 * the browser it comes from `window.__AECI_MY_STACK__`, which the SSR Worker writes only
 * when the switch is on. Anything else is off.
 */
import { REQUEST_CONTEXT, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MY_STACK_ON } from './my-stack-flag';

type Global = { __AECI_MY_STACK__?: unknown };

function read(context?: unknown): boolean {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      ...(context === undefined ? [] : [{ provide: REQUEST_CONTEXT, useValue: context }]),
    ],
  });
  return TestBed.inject(MY_STACK_ON);
}

describe('MY_STACK_ON (AECI-2474)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => {
    delete (globalThis as Global).__AECI_MY_STACK__;
  });

  it('is off in the browser when the page carries no switch', () => {
    expect(read()).toBe(false);
  });

  it('is on in the browser when the page says so', () => {
    (globalThis as Global).__AECI_MY_STACK__ = { enabled: true };
    expect(read()).toBe(true);
  });

  it.each([{ enabled: 'true' }, { enabled: false }, null, true])(
    'is off in the browser for a malformed value %j',
    (value) => {
      (globalThis as Global).__AECI_MY_STACK__ = value;
      expect(read()).toBe(false);
    },
  );

  it('reads the request context on the server, not the page global', () => {
    (globalThis as Global).__AECI_MY_STACK__ = { enabled: true };
    expect(read({ myStackEnabled: false })).toBe(false);
    TestBed.resetTestingModule();
    expect(read({ myStackEnabled: true })).toBe(true);
  });
});
