import type { CaptureResult } from 'posthog-js';
import { describe, expect, it } from 'vitest';

import { sanitizePostHogEvent, stripSecretParams } from './posthog-url-sanitizer';

/**
 * Plain-Vitest (node) coverage for the PostHog `before_send` URL sanitizer.
 * The `?token=` on `/unsubscribe` and `/notifications/mute` is a bearer secret
 * and must never reach PostHog. Nor may a form answer in an `ng.form*`
 * parameter (AECI-1919).
 */

const ORIGIN = 'https://www.aecintegrations.com';

describe('stripSecretParams', () => {
  it('drops the only parameter and the trailing ?', () => {
    expect(stripSecretParams(`${ORIGIN}/unsubscribe?token=abc123`)).toBe(`${ORIGIN}/unsubscribe`);
  });

  it('keeps every other parameter in its original order and spelling', () => {
    expect(
      stripSecretParams(`${ORIGIN}/notifications/mute?utm_source=email&token=abc&b=1%202&flag`),
    ).toBe(`${ORIGIN}/notifications/mute?utm_source=email&b=1%202&flag`);
  });

  it('removes every token parameter, including repeats and an encoded key', () => {
    expect(stripSecretParams('/x?token=a&q=1&%74oken=b&token')).toBe('/x?q=1');
  });

  it('keeps the fragment', () => {
    expect(stripSecretParams(`${ORIGIN}/unsubscribe?token=abc#top`)).toBe(
      `${ORIGIN}/unsubscribe#top`,
    );
    expect(stripSecretParams('/a?x=1&token=abc#frag?token=z')).toBe('/a?x=1#frag?token=z');
  });

  it('handles relative URLs', () => {
    expect(stripSecretParams('/unsubscribe?token=abc')).toBe('/unsubscribe');
    expect(stripSecretParams('?token=abc&a=1')).toBe('?a=1');
  });

  it('does not touch look-alike parameter names', () => {
    const url = `${ORIGIN}/p?tokens=1&my_token=2&token_type=3`;
    expect(stripSecretParams(url)).toBe(url);
  });

  it('returns URLs with no query or no token unchanged', () => {
    expect(stripSecretParams(`${ORIGIN}/products/foo`)).toBe(`${ORIGIN}/products/foo`);
    expect(stripSecretParams(`${ORIGIN}/search?q=revit`)).toBe(`${ORIGIN}/search?q=revit`);
    expect(stripSecretParams('')).toBe('');
  });

  it('does not throw on malformed input', () => {
    expect(() => stripSecretParams('%E0%A4%A?token=x&%zz=1')).not.toThrow();
    expect(stripSecretParams('%E0%A4%A?token=x&%zz=1')).toBe('%E0%A4%A?%zz=1');
    expect(stripSecretParams('/a?%E0%A4%A=1&token=x')).toBe('/a?%E0%A4%A=1');
    expect(stripSecretParams('::not a url::?token=1')).toBe('::not a url::');
  });
});

describe('stripSecretParams on a nested return path (AECI-2428)', () => {
  it('drops the token from the path a return parameter holds', () => {
    const url = '/auth/login?return=%2Fclaims%2Foffer%3Ftoken%3Dabc';
    expect(stripSecretParams(url)).toBe('/auth/login?return=%2Fclaims%2Foffer');
  });

  it('drops it one level down, inside welcome next', () => {
    const url = `https://example.com/welcome?next=${encodeURIComponent('/claims/offer?token=abc&x=1')}`;
    expect(stripSecretParams(url)).toBe(
      `https://example.com/welcome?next=${encodeURIComponent('/claims/offer?x=1')}`,
    );
  });

  it('leaves a return path with no token untouched, byte for byte', () => {
    const url = '/auth/login?return=%2Fvendors%2Facme%3Fpage%3D2';
    expect(stripSecretParams(url)).toBe(url);
  });
});

// AECI-2550 (`MY_STACK_SPEC.md` §4.4): the signed-out "Add to my stack" returns to a
// bare product page, so its sign-in or callback page view would name the product.
describe('stripSecretParams on a product return path (AECI-2550)', () => {
  it('reduces a bare product return path to the route template', () => {
    expect(stripSecretParams('/auth/login?return=%2Fproducts%2Ffixture-procore')).toBe(
      '/auth/login?return=%2Fproducts%2F%3Aslug',
    );
    expect(stripSecretParams(`${ORIGIN}/auth/login?return=/products/revit/`)).toBe(
      `${ORIGIN}/auth/login?return=%2Fproducts%2F%3Aslug`,
    );
  });

  it('reduces it inside a nested welcome next too', () => {
    const inner = `/welcome?next=${encodeURIComponent('/products/revit')}`;
    const out = stripSecretParams(`/auth/login?return=${encodeURIComponent(inner)}`);
    expect(decodeURIComponent(decodeURIComponent(out))).not.toContain('revit');
  });

  it('leaves the review return path and every other path alone', () => {
    const review = '/auth/login?return=%2Fproducts%2Frevit%2Freview';
    expect(stripSecretParams(review)).toBe(review);
    const vendor = '/auth/login?return=%2Fvendors%2Facme';
    expect(stripSecretParams(vendor)).toBe(vendor);
  });

  // AECI-2477: the sign-in dialog does not load /auth/login. Its methods come back
  // through /auth/callback with the same return, beside the method word.
  it('reduces the return on the callback page the dialog comes back through', () => {
    expect(
      stripSecretParams(`${ORIGIN}/auth/callback?method=google&return=%2Fproducts%2Frevit`),
    ).toBe(`${ORIGIN}/auth/callback?method=google&return=%2Fproducts%2F%3Aslug`);
    const event = {
      event: '$pageview',
      properties: {
        $current_url: `${ORIGIN}/auth/callback?return=%2Fproducts%2Frevit&method=magic_link`,
        $session_entry_url: `${ORIGIN}/auth/callback?return=%2Fproducts%2Frevit&method=magic_link`,
      },
    } as unknown as CaptureResult;
    expect(JSON.stringify(sanitizePostHogEvent(event))).not.toContain('revit');
  });

  it('scrubs the sign-in page view the SDK builds, and the next page referrer', () => {
    const event = {
      event: '$pageview',
      properties: {
        $current_url: `${ORIGIN}/auth/login?return=%2Fproducts%2Frevit`,
        $referrer: `${ORIGIN}/auth/login?return=%2Fproducts%2Frevit`,
      },
    } as unknown as CaptureResult;
    expect(JSON.stringify(sanitizePostHogEvent(event))).not.toContain('revit');
  });
});

describe('stripSecretParams on form answers (AECI-1919)', () => {
  it('drops every ng.form* field a native pre-hydration submit put in the query', () => {
    expect(
      stripSecretParams(
        `${ORIGIN}/vendor-program/list-your-product?ng.form28.listing_name=Acme&ng.form28.submitter_email=jane%40example.com`,
      ),
    ).toBe(`${ORIGIN}/vendor-program/list-your-product`);
  });

  it('keeps the other parameters in order, the fragment, and an encoded key', () => {
    expect(
      stripSecretParams('/products?page=2&ng.form2.email=a%40b.c&sort=name&ng%2Eform3.x=1#reviews'),
    ).toBe('/products?page=2&sort=name#reviews');
  });

  it('matches the ng.form prefix in any case', () => {
    expect(stripSecretParams('/roadmap?NG.FORM3.email=a&Ng.Form4.x=b&page=1')).toBe(
      '/roadmap?page=1',
    );
  });

  it('strips token and form fields together', () => {
    expect(stripSecretParams('/unsubscribe?token=abc&ng.form1.email=x')).toBe('/unsubscribe');
  });

  it('leaves look-alike names and the search query alone', () => {
    expect(stripSecretParams('/search?q=ng.form&form=1&ngform=2')).toBe(
      '/search?q=ng.form&form=1&ngform=2',
    );
  });

  it('scrubs the answers out of $current_url on an event', () => {
    const out = sanitizePostHogEvent(
      event({
        properties: { $current_url: `${ORIGIN}/roadmap?ng.form30.email=jane%40example.com` },
      }),
    );
    expect(out?.properties).toEqual({ $current_url: `${ORIGIN}/roadmap` });
  });
});

function event(partial: Partial<CaptureResult>): CaptureResult {
  return { uuid: 'u', event: '$pageview', properties: {}, ...partial };
}

describe('sanitizePostHogEvent', () => {
  it('scrubs $current_url, $referrer and $pathname on the event', () => {
    const out = sanitizePostHogEvent(
      event({
        properties: {
          $current_url: `${ORIGIN}/notifications/mute?token=abc`,
          $referrer: `${ORIGIN}/unsubscribe?token=def&utm_medium=email`,
          $pathname: '/unsubscribe?token=ghi',
          $host: 'www.aecintegrations.com',
          other: `${ORIGIN}/?token=left-alone`,
        },
      }),
    );
    expect(out?.properties).toEqual({
      $current_url: `${ORIGIN}/notifications/mute`,
      $referrer: `${ORIGIN}/unsubscribe?utm_medium=email`,
      $pathname: '/unsubscribe',
      $host: 'www.aecintegrations.com',
      other: `${ORIGIN}/?token=left-alone`,
    });
  });

  it('scrubs the first-touch copies in $set and $set_once', () => {
    const out = sanitizePostHogEvent(
      event({
        $set: { $current_url: `${ORIGIN}/unsubscribe?token=a` },
        $set_once: {
          $initial_current_url: `${ORIGIN}/unsubscribe?token=a`,
          $initial_referrer: `${ORIGIN}/notifications/mute?token=b`,
          $initial_pathname: '/unsubscribe',
        },
      }),
    );
    expect(out?.$set).toEqual({ $current_url: `${ORIGIN}/unsubscribe` });
    expect(out?.$set_once).toEqual({
      $initial_current_url: `${ORIGIN}/unsubscribe`,
      $initial_referrer: `${ORIGIN}/notifications/mute`,
      $initial_pathname: '/unsubscribe',
    });
  });

  it('scrubs the $session_entry_* copies the SDK puts on every event of a session', () => {
    const out = sanitizePostHogEvent(
      event({
        event: '$web_vitals',
        properties: {
          $session_entry_url: `${ORIGIN}/unsubscribe?token=a&utm_source=email`,
          $session_entry_referrer: `${ORIGIN}/notifications/mute?token=b`,
          $session_entry_pathname: '/notifications/mute?token=c',
        },
      }),
    );
    expect(out?.properties).toEqual({
      $session_entry_url: `${ORIGIN}/unsubscribe?utm_source=email`,
      $session_entry_referrer: `${ORIGIN}/notifications/mute`,
      $session_entry_pathname: '/notifications/mute',
    });
  });

  it('passes null through and ignores non-string URL properties', () => {
    expect(sanitizePostHogEvent(null)).toBeNull();
    const out = sanitizePostHogEvent(
      event({ properties: { $current_url: 42, $referrer: null, $pathname: undefined } }),
    );
    expect(out?.properties).toEqual({ $current_url: 42, $referrer: null, $pathname: undefined });
  });
});
