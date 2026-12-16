import type { CaptureResult } from 'posthog-js';
import { describe, expect, it } from 'vitest';

import {
  dropInjectedScriptExceptions,
  dropMaskedScriptError,
  isInjectedScriptException,
} from './posthog-exception-filter';

/** Plain-Vitest (node) coverage for the injected-script exception filter. */

const BRAVE_IOS =
  "undefined is not an object (evaluating 'window.ethereum.selectedAddress = undefined')";

function exceptionEvent(values: string[]): CaptureResult {
  return {
    uuid: 'u',
    event: '$exception',
    properties: {
      $exception_list: values.map((value) => ({ type: 'TypeError', value })),
      $exception_values: values,
    },
  } as CaptureResult;
}

describe('dropInjectedScriptExceptions', () => {
  it('drops the Brave iOS wallet-shim TypeError', () => {
    expect(dropInjectedScriptExceptions(exceptionEvent([BRAVE_IOS]))).toBeNull();
  });

  it('falls back to $exception_values when $exception_list is absent', () => {
    const event = {
      uuid: 'u',
      event: '$exception',
      properties: { $exception_values: [BRAVE_IOS] },
    } as CaptureResult;
    expect(isInjectedScriptException(event)).toBe(true);
  });

  it('keeps an app error', () => {
    const event = exceptionEvent(["Cannot read properties of undefined (reading 'slug')"]);
    expect(dropInjectedScriptExceptions(event)).toBe(event);
  });

  it('keeps an event that mixes an injected error with a real one', () => {
    const event = exceptionEvent([BRAVE_IOS, 'NG0100: ExpressionChangedAfterItHasBeenChecked']);
    expect(dropInjectedScriptExceptions(event)).toBe(event);
  });

  it('keeps an exception event with no messages', () => {
    const event = { uuid: 'u', event: '$exception', properties: {} } as CaptureResult;
    expect(dropInjectedScriptExceptions(event)).toBe(event);
  });

  it('never inspects non-exception events', () => {
    const event = {
      uuid: 'u',
      event: '$pageview',
      properties: { $exception_values: [BRAVE_IOS] },
    } as CaptureResult;
    expect(dropInjectedScriptExceptions(event)).toBe(event);
  });

  it('passes null through', () => {
    expect(dropInjectedScriptExceptions(null)).toBeNull();
  });
});

describe('dropInjectedScriptExceptions: the CefSharp scanner signature (AECI-2458)', () => {
  // The two shapes seen in production, read from PostHog on 2026-12-16.
  const SCANNER = 'Object Not Found Matching Id:2, MethodName:update, ParamCount:4';
  const SCANNER_REJECTION = `Non-Error promise rejection captured with value: ${SCANNER}`;

  it('drops the Error copy', () => {
    expect(dropInjectedScriptExceptions(exceptionEvent([SCANNER]))).toBeNull();
  });

  it('drops the UnhandledRejection copy that posthog-js prefixes', () => {
    expect(dropInjectedScriptExceptions(exceptionEvent([SCANNER_REJECTION]))).toBeNull();
  });

  it('drops any id, method name and parameter count', () => {
    const other = 'Object Not Found Matching Id:13, MethodName:invokeCallback, ParamCount:0';
    expect(dropInjectedScriptExceptions(exceptionEvent([other]))).toBeNull();
  });

  it.each([
    ['extra text after the signature', `${SCANNER} (retrying)`],
    ['extra text before the signature', `Uncaught ${SCANNER}`],
    ['a different prefix', `Unhandled rejection: ${SCANNER}`],
    ['a non-numeric id', 'Object Not Found Matching Id:abc, MethodName:update, ParamCount:4'],
    ['a missing field', 'Object Not Found Matching Id:2, MethodName:update'],
    ['different wording', 'Object not found matching id 2'],
  ])('keeps a near miss: %s', (_label, value) => {
    const event = exceptionEvent([value]);
    expect(dropInjectedScriptExceptions(event)).toBe(event);
  });

  it('keeps an event that mixes the signature with a real error', () => {
    const event = exceptionEvent([SCANNER, "Cannot read properties of undefined (reading 'slug')"]);
    expect(dropInjectedScriptExceptions(event)).toBe(event);
  });
});

function maskedExceptionEvent(list: unknown[]): CaptureResult {
  return {
    uuid: 'u',
    event: '$exception',
    properties: { $exception_list: list },
  } as unknown as CaptureResult;
}

describe('dropMaskedScriptError', () => {
  it('drops the synthetic exception autocapture builds from window.onerror', () => {
    const event = maskedExceptionEvent([
      { type: 'Error', value: 'Script error.', mechanism: { handled: false, synthetic: true } },
    ]);
    expect(dropMaskedScriptError(event)).toBeNull();
  });

  it('drops a "Script error." entry with no frames', () => {
    const event = maskedExceptionEvent([
      { type: 'Error', value: 'Script error.', stacktrace: { type: 'raw', frames: [] } },
    ]);
    expect(dropMaskedScriptError(event)).toBeNull();
  });

  it('keeps a real error that happens to say "Script error." and has frames', () => {
    const event = maskedExceptionEvent([
      {
        type: 'Error',
        value: 'Script error.',
        mechanism: { synthetic: false },
        stacktrace: { type: 'raw', frames: [{ filename: '/main.js', lineno: 12 }] },
      },
    ]);
    expect(dropMaskedScriptError(event)).toBe(event);
  });

  it('keeps any other exception', () => {
    const event = maskedExceptionEvent([
      { type: 'TypeError', value: 'x is undefined', mechanism: { synthetic: true } },
    ]);
    expect(dropMaskedScriptError(event)).toBe(event);
  });

  it('keeps a chained exception list', () => {
    const event = maskedExceptionEvent([
      { type: 'Error', value: 'Script error.', mechanism: { synthetic: true } },
      { type: 'Error', value: 'cause' },
    ]);
    expect(dropMaskedScriptError(event)).toBe(event);
  });

  it('passes non-exception events and null through', () => {
    const event = { uuid: 'u', event: '$pageview', properties: {} } as unknown as CaptureResult;
    expect(dropMaskedScriptError(event)).toBe(event);
    expect(dropMaskedScriptError(null)).toBeNull();
  });
});
