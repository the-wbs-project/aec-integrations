import type { CaptureResult } from 'posthog-js';
import { describe, expect, it } from 'vitest';

import {
  isPrivateSelector,
  sanitizeSelector,
  sanitizeWebVitalsEvent,
  type SelectorRoot,
} from './posthog-web-vitals-sanitizer';

const USER_ID = '9ce19c73-6d54-4b97-b6bf-c724ab8e9bad';

function vitals(properties: Record<string, unknown>): CaptureResult {
  return { event: '$web_vitals', properties } as unknown as CaptureResult;
}

describe('sanitizeSelector (AECI-2502)', () => {
  it('replaces an id that embeds a user id with [id]', () => {
    expect(sanitizeSelector(`div.flex>#vendor-seat-remove-start-${USER_ID}`)).toBe('div.flex>[id]');
    expect(sanitizeSelector(`button#vendor-seat-remove-start-${USER_ID}`)).toBe('button[id]');
  });

  it('keeps a letters-and-hyphens id', () => {
    expect(sanitizeSelector('#main>app-legal-page>div.bg-(--surface-base)')).toBe(
      '#main>app-legal-page>div.bg-(--surface-base)',
    );
  });

  it('replaces ids with digits, underscores or an @', () => {
    expect(sanitizeSelector('#row_42')).toBe('[id]');
    expect(sanitizeSelector('#person@example.com')).toBe('[id]');
  });

  it('drops class tokens with an @ and keeps the rest', () => {
    expect(sanitizeSelector('span.text-t-14.person@example')).toBe('span.text-t-14');
  });

  it('caps the length', () => {
    expect(sanitizeSelector(Array(100).fill('div.a').join('>')).length).toBeLessThanOrEqual(200);
  });
});

describe('sanitizeWebVitalsEvent (AECI-2502)', () => {
  it('removes the user id from an INP interaction target', () => {
    const event = vitals({
      $web_vitals_INP_event: {
        name: 'INP',
        value: 240,
        attribution: {
          interactionTarget: `td>#vendor-seat-remove-confirm-${USER_ID}`,
          interactionType: 'pointer',
          inputDelay: 12,
          interactionTargetElement: { id: USER_ID },
          longAnimationFrameEntries: [{ scripts: [{ sourceURL: 'https://x/?token=s' }] }],
        },
      },
    });
    const out = JSON.stringify(sanitizeWebVitalsEvent(event));
    expect(out).not.toContain(USER_ID);
    expect(out).not.toContain('token');
    expect(event.properties['$web_vitals_INP_event']).toEqual({
      name: 'INP',
      value: 240,
      attribution: { interactionTarget: 'td>[id]', interactionType: 'pointer', inputDelay: 12 },
    });
  });

  it('drops URLs, raw entries and unknown attribution fields', () => {
    const event = vitals({
      $web_vitals_LCP_event: {
        name: 'LCP',
        value: 2100,
        entries: [{ id: USER_ID, url: 'https://cdn/x.png' }],
        attribution: {
          target: 'img.logo',
          url: 'https://cdn/x.png?sig=abc',
          navigationEntry: { name: 'https://www.aecintegrations.com/x?token=secret' },
          lcpEntry: {},
          resourceLoadDelay: 10,
          loadState: 'complete',
          somethingNew: 'x',
        },
      },
    });
    sanitizeWebVitalsEvent(event);
    expect(event.properties['$web_vitals_LCP_event']).toEqual({
      name: 'LCP',
      value: 2100,
      attribution: { target: 'img.logo', resourceLoadDelay: 10, loadState: 'complete' },
    });
  });

  it('strips secret params from the metric URL copy', () => {
    const event = vitals({
      $web_vitals_CLS_event: {
        name: 'CLS',
        $current_url: 'https://www.aecintegrations.com/claim?token=secret&x=1',
      },
    });
    sanitizeWebVitalsEvent(event);
    expect(event.properties['$web_vitals_CLS_event']).toEqual({
      name: 'CLS',
      $current_url: 'https://www.aecintegrations.com/claim?x=1',
    });
  });

  it('rejects an unknown enum value', () => {
    const event = vitals({
      $web_vitals_FCP_event: { name: 'FCP', attribution: { loadState: 'mine', firstByteToFCP: 3 } },
    });
    sanitizeWebVitalsEvent(event);
    expect(event.properties['$web_vitals_FCP_event']).toEqual({
      name: 'FCP',
      attribution: { firstByteToFCP: 3 },
    });
  });

  it('leaves other events and null alone', () => {
    const other = { event: '$exception', properties: { a: { b: 1 } } } as unknown as CaptureResult;
    expect(sanitizeWebVitalsEvent(other)).toEqual({
      event: '$exception',
      properties: { a: { b: 1 } },
    });
    expect(sanitizeWebVitalsEvent(null)).toBeNull();
  });
});

// AECI-2550 (`MY_STACK_SPEC.md` §4.4): the INP target of a press on "Add to my stack" on
// `/products/<slug>` would pair the reader with that product. A target inside a private
// region (`ph-no-capture`) is left out.
describe('private selectors (AECI-2550)', () => {
  /** A page where every element the selector matches is, or is not, private. */
  function root(privateMatch: boolean, seen: string[] = []): SelectorRoot {
    return {
      querySelectorAll: (selector: string) => {
        seen.push(selector);
        return [{ closest: () => (privateMatch ? {} : null) }];
      },
    };
  }

  it('treats the private class or a stack element in the path as private', () => {
    expect(isPrivateSelector('aec-stack-save-button>button.grow', root(false))).toBe(true);
    expect(isPrivateSelector('div.ph-no-capture>span', root(false))).toBe(true);
  });

  it('asks the page when the text does not say, escaping Tailwind classes', () => {
    const seen: string[] = [];
    expect(isPrivateSelector('button.aria-pressed:bg-(--x)>span', root(true, seen))).toBe(true);
    expect(isPrivateSelector('a.text-t-14', root(false))).toBe(false);
    expect(seen[0]).not.toBe('button.aria-pressed:bg-(--x)>span');
  });

  it('drops a private INP target from the event, and keeps the timings', () => {
    const event = vitals({
      $current_url: 'https://www.aecintegrations.com/products/revit',
      $web_vitals_INP_event: {
        name: 'INP',
        value: 180,
        attribution: {
          interactionTarget: 'aec-stack-save-button.ph-no-capture>button.grow>span',
          interactionType: 'pointer',
          inputDelay: 4,
        },
      },
    });
    sanitizeWebVitalsEvent(event);
    expect(event.properties['$web_vitals_INP_event']).toEqual({
      name: 'INP',
      value: 180,
      attribution: { interactionType: 'pointer', inputDelay: 4 },
    });
  });
});
