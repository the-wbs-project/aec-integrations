/**
 * Tests for the `Analytics` service (AECI-239; two-mode init AECI-643). Named
 * `.component.spec.ts` so it runs under `ng test` — it needs Angular DI
 * (`PLATFORM_ID`, `effect`) and the DOM (`analyticsDimensions()` reads
 * `<html lang>` / `data-theme`).
 *
 * The PostHog SDK is never loaded: `posthog-js` is mocked module-wide (belt),
 * and a fake client is provided through the `POSTHOG_CLIENT_FACTORY` seam
 * (braces — the `search-rum` / `SEARCH_ENGINE_FACTORY` idiom), so every event's
 * payload — including the required `locale` + `theme` dimensions — is asserted
 * on a `vi.fn()`.
 */
import { PLATFORM_ID, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationEnd, Router } from '@angular/router';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('posthog-js/dist/module.full.no-external', async () => {
  const { posthogJsModuleMock } = await import('./posthog-js.harness');
  return posthogJsModuleMock();
});

import {
  Analytics,
  INTERNAL_PERSON_PROPERTY,
  VENDOR_GROUP_TYPE,
  type PlanCtaPage,
  type PlanCtaPlacement,
} from './analytics';
import { CONSENT_STORAGE_KEY, ConsentService, type ConsentState } from './consent';
import { scrubStackEvent } from './posthog-stack-scrubber';
import {
  POSTHOG_CLIENT_FACTORY,
  TIER_3_PRODUCT_ANALYTICS_CONFIG,
  type PostHogClient,
} from './posthog-client';

/** Resolve queued fire-and-forget `boot().then(capture)` microtasks. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(
  opts: {
    platform?: 'browser' | 'server';
    consent?: ConsentState;
    /** Use the real `ConsentService`, so it reads DNT/GPC and storage itself. */
    realConsent?: boolean;
  } = {},
) {
  const events = new Subject<NavigationEnd>();
  const state = signal<ConsentState>(opts.consent ?? 'granted');
  const client = {
    capture: vi.fn(),
    register: vi.fn(),
    set_config: vi.fn(),
    captureException: vi.fn(),
    historyAutocapture: { startIfEnabled: vi.fn() },
    identify: vi.fn(),
    setPersonProperties: vi.fn(),
    group: vi.fn(),
    reset: vi.fn(),
  };
  const factory = vi.fn((): Promise<PostHogClient | null> => Promise.resolve(client));

  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: PLATFORM_ID, useValue: opts.platform ?? 'browser' },
      { provide: Router, useValue: { events } },
      ...(opts.realConsent ? [] : [{ provide: ConsentService, useValue: { state } }]),
      { provide: POSTHOG_CLIENT_FACTORY, useValue: factory },
    ],
  });
  const analytics = TestBed.inject(Analytics);
  return { analytics, client, factory, state, events };
}

const nav = (id: number, url: string) => new NavigationEnd(id, url, url);

/** Names of the events captured so far, ignoring their payloads. */
const captured = (client: { capture: ReturnType<typeof vi.fn> }): string[] =>
  client.capture.mock.calls.map((c) => c[0] as string);

const SEARCH_INPUT = {
  query: 'revit',
  results_count: 8,
  results_products: 6,
  results_vendors: 2,
  filters_applied: ['categories'],
  status: 'ok',
  duration_ms: 7,
  results_bucket: '6-20',
};

beforeEach(() => {
  document.documentElement.lang = 'en-US';
  delete document.documentElement.dataset['theme'];
});

afterEach(() => {
  delete document.documentElement.dataset['theme'];
});

describe('Analytics — custom events carry locale + theme (§14.1)', () => {
  it('every typed method fires its event with the locale + theme dimensions', async () => {
    const { analytics, client } = setup();

    analytics.searchPerformed(SEARCH_INPUT);
    analytics.productViewed('prod-1');
    analytics.integrationViewed('prod-a', 'prod-b');
    analytics.reviewSubmitted('prod-1');
    analytics.reviewUpdateSubmitted({ product_id: 'prod-1', rerated: true });
    analytics.claimRequested({
      target_type: 'vendor',
      slug: 'autodesk',
      request_id: 'req-1',
      confirmation_required: false,
      found_via: null,
    });
    analytics.correctionRequested({ target_type: 'product', slug: 'revit', request_id: 'req-2' });
    analytics.externalLinkClicked({
      destination: 'https://x.com',
      source: 'product_detail',
      owner_vendor_id: 'vendor-1',
      link_origin: 'vendor',
      source_entity_type: 'product',
      source_entity_id: 'prod-1',
      link_purpose: 'website',
    });
    analytics.mailingListSignup({ source: 'home_closing_cta', found_via: null });
    await flush();

    const dims = { locale: 'en-US', theme: 'light' };
    expect(client.capture).toHaveBeenCalledWith(
      'search_performed',
      expect.objectContaining({
        query: 'revit',
        results_count: 8,
        filters_applied: ['categories'],
        ...dims,
      }),
    );
    expect(client.capture).toHaveBeenCalledWith(
      'product_viewed',
      expect.objectContaining({ product_id: 'prod-1', source: 'direct', ...dims }),
    );
    expect(client.capture).toHaveBeenCalledWith(
      'integration_viewed',
      expect.objectContaining({
        product_a_id: 'prod-a',
        product_b_id: 'prod-b',
        source: 'direct',
        ...dims,
      }),
    );
    expect(client.capture).toHaveBeenCalledWith(
      'review_submitted',
      expect.objectContaining({ product_id: 'prod-1', ...dims }),
    );
    // AECI-1613: ids and a flag only, never the update's text.
    expect(client.capture).toHaveBeenCalledWith(
      'review_update_submitted',
      expect.objectContaining({ product_id: 'prod-1', rerated: true, ...dims }),
    );
    expect(client.capture).not.toHaveBeenCalledWith(
      'review_update_submitted',
      expect.objectContaining({ body: expect.anything() }),
    );
    expect(client.capture).toHaveBeenCalledWith(
      'claim_requested',
      expect.objectContaining({
        target_type: 'vendor',
        slug: 'autodesk',
        request_id: 'req-1',
        ...dims,
      }),
    );
    expect(client.capture).toHaveBeenCalledWith(
      'correction_requested',
      expect.objectContaining({
        target_type: 'product',
        slug: 'revit',
        request_id: 'req-2',
        ...dims,
      }),
    );
    expect(client.capture).toHaveBeenCalledWith(
      'external_link_clicked',
      expect.objectContaining({
        destination: 'https://x.com',
        source: 'product_detail',
        owner_vendor_id: 'vendor-1',
        link_origin: 'vendor',
        source_entity_type: 'product',
        source_entity_id: 'prod-1',
        link_purpose: 'website',
        ...dims,
      }),
    );
    expect(client.capture).toHaveBeenCalledWith(
      'mailing_list_signup',
      expect.objectContaining({ source: 'home_closing_cta', ...dims }),
    );
  });

  it('external_link_clicked sends a null owner as a present key, never omits it (AECI-933)', async () => {
    const { analytics, client } = setup();
    analytics.externalLinkClicked({
      destination: 'https://example.com/listing',
      source: 'pair_detail',
      owner_vendor_id: null,
      link_origin: 'aeci',
      source_entity_type: 'pair',
      source_entity_id: 'a:b',
      link_purpose: 'listing',
    });
    await flush();
    const call = client.capture.mock.calls.find(([event]) => event === 'external_link_clicked');
    const properties = call?.[1] as Record<string, unknown>;
    expect(properties).toHaveProperty('owner_vendor_id', null);
    expect(properties).toMatchObject({
      link_origin: 'aeci',
      source_entity_type: 'pair',
      source_entity_id: 'a:b',
      link_purpose: 'listing',
    });
  });

  it('search_performed carries the re-homed status / duration_ms / results_bucket (§3.9)', async () => {
    const { analytics, client } = setup();
    analytics.searchPerformed(SEARCH_INPUT);
    await flush();
    expect(client.capture).toHaveBeenCalledWith(
      'search_performed',
      expect.objectContaining({ status: 'ok', duration_ms: 7, results_bucket: '6-20' }),
    );
  });

  it('autocomplete_searched carries status / duration_ms / results_bucket / superseded only (AECI-717)', async () => {
    const { analytics, client } = setup();
    analytics.autocompleteSearched({
      status: 'ok',
      duration_ms: 41,
      results_bucket: '1-5',
      superseded: false,
    });
    await flush();
    const call = client.capture.mock.calls.find((c) => c[0] === 'autocomplete_searched');
    expect(call?.[1]).toEqual({
      status: 'ok',
      duration_ms: 41,
      results_bucket: '1-5',
      superseded: false,
      locale: 'en-US',
      theme: 'light',
    });
  });

  it('does not fire autocomplete_searched before consent is granted', async () => {
    const { analytics, client } = setup({ consent: 'unknown' });
    TestBed.tick();
    analytics.autocompleteSearched({
      status: 'ok',
      duration_ms: 41,
      results_bucket: '1-5',
      superseded: false,
    });
    await flush();
    expect(captured(client)).not.toContain('autocomplete_searched');
  });

  it('fires plan_cta_clicked with the plan and the placement once consented', async () => {
    const { analytics, client } = setup();
    TestBed.tick();
    analytics.planCtaClicked({ plan: 'managed', placement: 'rail', page: 'docs_plans' });
    await flush();
    expect(client.capture).toHaveBeenCalledWith(
      'plan_cta_clicked',
      expect.objectContaining({
        plan: 'managed',
        placement: 'rail',
        page: 'docs_plans',
        locale: 'en-US',
      }),
    );
  });

  // VENDOR_PROGRAM_PAGE_SPEC.md §9: the page it sat on. The search-result placement
  // was retired on 2026-10-12 with Find your product.
  it('fires plan_cta_clicked with page vendor_program', async () => {
    const { analytics, client } = setup();
    TestBed.tick();
    const placement: PlanCtaPlacement = 'card';
    const page: PlanCtaPage = 'vendor_program';
    analytics.planCtaClicked({ plan: 'free', placement, page });
    await flush();
    expect(client.capture).toHaveBeenCalledWith(
      'plan_cta_clicked',
      expect.objectContaining({ plan: 'free', placement: 'card', page: 'vendor_program' }),
    );
    // @ts-expect-error a placement outside the union does not compile.
    const unknown: PlanCtaPlacement = 'sidebar';
    expect(unknown).toBe('sidebar');
    // @ts-expect-error the retired search-result placement no longer compiles.
    const retired: PlanCtaPlacement = 'search_result';
    expect(retired).toBe('search_result');
  });

  it('does not fire plan_cta_clicked before consent is granted', async () => {
    const { analytics, client } = setup({ consent: 'unknown' });
    TestBed.tick();
    analytics.planCtaClicked({ plan: 'managed', placement: 'top', page: 'docs_plans' });
    await flush();
    expect(captured(client)).not.toContain('plan_cta_clicked');
  });

  // AECI-1293 (VENDOR_PROGRAM_PAGE_SPEC.md §15.7): a step, never typed text.
  it('fires claim_dialog_step with step, page, entry and path only', async () => {
    const { analytics, client } = setup();
    TestBed.tick();
    analytics.claimDialogStep({
      step: 'you',
      page: 'vendor_program',
      entry: 'card',
      path: 'typed',
    });
    analytics.claimDialogStep({ step: 'find', page: 'docs_plans', entry: 'top' });
    await flush();
    const calls = client.capture.mock.calls.filter((call) => call[0] === 'claim_dialog_step');
    expect(calls[0]![1]).toEqual(
      expect.objectContaining({
        step: 'you',
        page: 'vendor_program',
        entry: 'card',
        path: 'typed',
      }),
    );
    // `find` has no path yet: the key is absent, not empty.
    expect(Object.keys(calls[1]![1] as object)).not.toContain('path');
  });

  // AECI-1365: the plan question is gone. AECI-1435 added `confirmation_required`.
  it('fires listing_requested with the page and confirmation_required only', async () => {
    const { analytics, client } = setup();
    TestBed.tick();
    analytics.listingRequested({
      page: 'vendor_program',
      confirmation_required: true,
      found_via: null,
    });
    await flush();
    const props = client.capture.mock.calls.find(
      (call) => call[0] === 'listing_requested',
    )![1] as Record<string, unknown>;
    expect(props).toEqual(
      expect.objectContaining({ page: 'vendor_program', confirmation_required: true }),
    );
    for (const key of ['plan_interest', 'listing_name', 'website', 'email', 'name']) {
      expect(Object.keys(props)).not.toContain(key);
    }
  });

  // AECI-1063: the "How did you find us?" channel rides three events as an
  // allow-listed enum. The free-text follow-up never does.
  it('carries found_via as the enum on claim, listing and signup events, never the detail', async () => {
    const { analytics, client } = setup();
    TestBed.tick();
    const detail = 'what is the best AEC integration directory';
    // A caller that spreads a wider object still sends only the allow-listed keys.
    const widened = { found_via: 'ai_tool' as const, found_via_detail: detail };
    analytics.claimRequested({
      target_type: 'vendor',
      slug: 'autodesk',
      request_id: 'req-1',
      confirmation_required: false,
      ...widened,
    });
    analytics.listingRequested({
      page: 'vendor_program',
      confirmation_required: false,
      ...widened,
      found_via: 'search',
    });
    analytics.mailingListSignup({ source: 'updates_page', ...widened, found_via: 'colleague' });
    analytics.mailingListSignup({ source: 'updates_page', found_via: null });
    await flush();

    const props = (event: string) =>
      client.capture.mock.calls.filter((c) => c[0] === event).map((c) => c[1]) as Record<
        string,
        unknown
      >[];
    expect(props('claim_requested')[0]).toMatchObject({ found_via: 'ai_tool' });
    expect(props('listing_requested')[0]).toMatchObject({ found_via: 'search' });
    expect(props('mailing_list_signup')[0]).toMatchObject({ found_via: 'colleague' });
    expect(props('mailing_list_signup')[1]).toMatchObject({ found_via: null });
    const everything = JSON.stringify(client.capture.mock.calls);
    expect(everything).not.toContain(detail);
    expect(everything).not.toContain('found_via_detail');
  });

  it('does not fire mailing_list_signup before consent is granted', async () => {
    const { analytics, client } = setup({ consent: 'unknown' });
    TestBed.tick();
    analytics.mailingListSignup({ source: 'home_closing_cta', found_via: null });
    await flush();
    expect(captured(client)).not.toContain('mailing_list_signup');
  });

  it('reads the live locale + theme from the <html> element', async () => {
    document.documentElement.lang = 'fr-FR';
    document.documentElement.dataset['theme'] = 'dark';
    const { analytics, client } = setup();

    analytics.integrationViewed('prod-a', 'prod-b');
    await flush();

    expect(client.capture).toHaveBeenCalledWith(
      'integration_viewed',
      expect.objectContaining({ locale: 'fr-FR', theme: 'dark' }),
    );
  });
});

describe('Analytics — Tier 2 operational slice (§3.3, runs for EVERY visitor)', () => {
  // AECI-2568: the Privacy Policy limits pre-consent telemetry to error reports and
  // performance measurements. Boot must send no event of its own, so the retired
  // `app_started` beacon (or anything like it) fails these.
  it('boots the client with NO consent decision and sends no event', async () => {
    const { client, factory } = setup({ consent: 'unknown' });
    TestBed.tick();
    await flush();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(captured(client)).toEqual([]);
  });

  it('boots the client when consent is DENIED and sends no event', async () => {
    const { client, factory } = setup({ consent: 'denied' });
    TestBed.tick();
    await flush();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(captured(client)).toEqual([]);
  });

  describe('with a browser privacy signal over a stored Accept', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      localStorage.removeItem(CONSENT_STORAGE_KEY);
    });

    const signals = {
      'Do Not Track': { doNotTrack: '1' },
      'Global Privacy Control': { globalPrivacyControl: true },
    } as const;

    for (const [name, props] of Object.entries(signals)) {
      it(`${name}: boots, sends no event, stays at Tier 2, still reports errors`, async () => {
        localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
        vi.stubGlobal(
          'navigator',
          Object.assign(Object.create(Object.getPrototypeOf(navigator) as object), props),
        );
        const { analytics, client, factory } = setup({ realConsent: true });
        expect(TestBed.inject(ConsentService).state()).toBe('denied');
        TestBed.tick();
        await flush();

        expect(factory).toHaveBeenCalledTimes(1);
        expect(captured(client)).toEqual([]);
        expect(client.set_config).not.toHaveBeenCalled();

        const error = new Error('kaboom');
        analytics.captureException(error);
        await flush();
        expect(client.captureException).toHaveBeenCalledWith(error);
        expect(captured(client)).toEqual([]);
      });
    }
  });

  it('sends no boot event after consent either: the first capture is $pageview', async () => {
    const { client } = setup({ consent: 'granted' });
    TestBed.tick();
    await flush();
    expect(captured(client)).toEqual(['$pageview']);
  });

  it('never upgrades to Tier 3 while consent is unknown or denied', async () => {
    for (const consent of ['unknown', 'denied'] as const) {
      const { client } = setup({ consent });
      TestBed.tick();
      await flush();
      expect(client.set_config).not.toHaveBeenCalled();
      expect(captured(client)).not.toContain('$pageview');
    }
  });

  it('reports an exception without consent (operational, not gated)', async () => {
    const { analytics, client } = setup({ consent: 'denied' });
    const error = new Error('kaboom');
    analytics.captureException(error);
    await flush();
    expect(client.captureException).toHaveBeenCalledWith(error);
  });

  it('is a total no-op on the server platform', async () => {
    const { analytics, client, factory } = setup({ platform: 'server' });
    analytics.productViewed('prod-1');
    analytics.captureException(new Error('x'));
    await flush();
    expect(client.capture).not.toHaveBeenCalled();
    expect(client.captureException).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });
});

describe('Analytics — Tier 3 upgrade in place (§3.3)', () => {
  it('upgrades the SAME client on grant: set_config, history patch, $pageview', async () => {
    const { client, state } = setup({ consent: 'unknown' });
    TestBed.tick();
    await flush();
    expect(client.set_config).not.toHaveBeenCalled();

    state.set('granted');
    TestBed.tick();
    await flush();

    expect(client.set_config).toHaveBeenCalledExactlyOnceWith({
      ...TIER_3_PRODUCT_ANALYTICS_CONFIG,
    });
    expect(client.historyAutocapture.startIfEnabled).toHaveBeenCalledTimes(1);
    expect(client.capture).toHaveBeenCalledWith('$pageview', {
      locale: 'en-US',
      theme: 'light',
    });
  });

  it('never re-inits the client — one factory call across both tiers', async () => {
    const { factory, state } = setup({ consent: 'unknown' });
    TestBed.tick();
    await flush();
    state.set('granted');
    TestBed.tick();
    await flush();
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('upgrades at most once even if the consent signal re-fires', async () => {
    const { client, state } = setup({ consent: 'granted' });
    TestBed.tick();
    await flush();
    state.set('denied');
    state.set('granted');
    TestBed.tick();
    await flush();
    expect(client.set_config).toHaveBeenCalledTimes(1);
  });

  it('boots the client at most once across many events', async () => {
    const { analytics, factory } = setup();
    analytics.productViewed('a');
    analytics.productViewed('b');
    analytics.reviewSubmitted('a');
    await flush();
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe('Analytics — product_viewed source inference', () => {
  it('is "direct" on the first view (no previous route)', async () => {
    const { analytics, client } = setup();
    analytics.productViewed('p');
    await flush();
    expect(client.capture).toHaveBeenCalledWith(
      'product_viewed',
      expect.objectContaining({ source: 'direct' }),
    );
  });

  it('is "search" when arriving from /search', async () => {
    const { analytics, client, events } = setup();
    events.next(nav(1, '/search?q=revit'));
    events.next(nav(2, '/products/x'));
    analytics.productViewed('x');
    await flush();
    expect(client.capture).toHaveBeenCalledWith(
      'product_viewed',
      expect.objectContaining({ source: 'search' }),
    );
  });

  it('is "browse" when arriving from a catalog index page', async () => {
    const { analytics, client, events } = setup();
    events.next(nav(1, '/products'));
    events.next(nav(2, '/products/x'));
    analytics.productViewed('x');
    await flush();
    expect(client.capture).toHaveBeenCalledWith(
      'product_viewed',
      expect.objectContaining({ source: 'browse' }),
    );
  });

  it('is "direct" when arriving from another detail page', async () => {
    const { analytics, client, events } = setup();
    events.next(nav(1, '/products/other'));
    events.next(nav(2, '/products/x'));
    analytics.productViewed('x');
    await flush();
    expect(client.capture).toHaveBeenCalledWith(
      'product_viewed',
      expect.objectContaining({ source: 'direct' }),
    );
  });
});

/**
 * Identity — AECI-649 / §AW8 (`docs/ANALYTICS.md` §8).
 *
 * The load-bearing property is the CONSENT INTERACTION, and it has to hold in
 * both directions: `identify()` and `group()` are Tier 3, so they must fire
 * once consent and the fact are BOTH present, whichever arrives second, and
 * never for a visitor who declined (or sends DNT/GPC, which `consent.ts` maps
 * to the same `'denied'`).
 */
describe('Analytics — identify (§AW8)', () => {
  it('identifies a consented, signed-in visitor with the user id and nothing else', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    TestBed.tick();
    await flush();

    analytics.identify('user-1');
    TestBed.tick();
    await flush();

    expect(client.identify).toHaveBeenCalledExactlyOnceWith('user-1');
  });

  it('does NOT identify a signed-in visitor who declined the banner', async () => {
    const { analytics, client } = setup({ consent: 'denied' });
    analytics.identify('user-1');
    TestBed.tick();
    await flush();
    expect(client.identify).not.toHaveBeenCalled();
  });

  it('does NOT identify while the banner is still unanswered', async () => {
    const { analytics, client } = setup({ consent: 'unknown' });
    analytics.identify('user-1');
    TestBed.tick();
    await flush();
    expect(client.identify).not.toHaveBeenCalled();
  });

  it('identifies when consent is granted AFTER sign-in (the other ordering)', async () => {
    const { analytics, client, state } = setup({ consent: 'unknown' });
    analytics.identify('user-1');
    TestBed.tick();
    await flush();
    expect(client.identify).not.toHaveBeenCalled();

    state.set('granted');
    TestBed.tick();
    await flush();

    expect(client.identify).toHaveBeenCalledExactlyOnceWith('user-1');
  });

  it('identifies only once when the same id is re-resolved on a later page', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('user-1');
    TestBed.tick();
    await flush();
    analytics.identify('user-1');
    TestBed.tick();
    await flush();
    expect(client.identify).toHaveBeenCalledTimes(1);
  });

  it('upgrades to Tier 3 before identifying — the id must not land on memory persistence', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('user-1');
    TestBed.tick();
    await flush();
    const upgradeOrder = client.set_config.mock.invocationCallOrder[0];
    const identifyOrder = client.identify.mock.invocationCallOrder[0];
    expect(upgradeOrder).toBeLessThan(identifyOrder);
  });

  it('is a no-op on the server platform', async () => {
    const { analytics, client } = setup({ platform: 'server', consent: 'granted' });
    analytics.identify('user-1');
    TestBed.tick();
    await flush();
    expect(client.identify).not.toHaveBeenCalled();
  });
});

describe('Analytics — vendor group (§AW8)', () => {
  it('groups the vendor by id, carrying only the display name', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.groupVendor({ id: 'vendor-1', name: 'Autodesk' });
    TestBed.tick();
    await flush();

    expect(client.group).toHaveBeenCalledExactlyOnceWith(VENDOR_GROUP_TYPE, 'vendor-1', {
      name: 'Autodesk',
    });
    expect(VENDOR_GROUP_TYPE).toBe('vendor');
  });

  it('does NOT group a vendor admin who declined the banner', async () => {
    const { analytics, client } = setup({ consent: 'denied' });
    analytics.groupVendor({ id: 'vendor-1', name: 'Autodesk' });
    TestBed.tick();
    await flush();
    expect(client.group).not.toHaveBeenCalled();
  });

  it('groups when consent is granted after the dashboard was already open', async () => {
    const { analytics, client, state } = setup({ consent: 'unknown' });
    analytics.groupVendor({ id: 'vendor-1', name: 'Autodesk' });
    TestBed.tick();
    await flush();
    expect(client.group).not.toHaveBeenCalled();

    state.set('granted');
    TestBed.tick();
    await flush();
    expect(client.group).toHaveBeenCalledExactlyOnceWith(VENDOR_GROUP_TYPE, 'vendor-1', {
      name: 'Autodesk',
    });
  });

  it('groups once across repeat navigations back to /vendor', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.groupVendor({ id: 'vendor-1', name: 'Autodesk' });
    TestBed.tick();
    await flush();
    analytics.groupVendor({ id: 'vendor-1', name: 'Autodesk' });
    TestBed.tick();
    await flush();
    expect(client.group).toHaveBeenCalledTimes(1);
  });
});

/**
 * The internal-user tag — AECI-1053 (`docs/ANALYTICS.md` §9).
 *
 * `AnalyticsIdentity` decides WHO is internal (admin role only; its spec pins
 * that). This block pins HOW the tag is written: consent-gated like
 * `identify`, bound to the identified user, after `identify`, and as its own
 * `$set` rather than a rider on `identify`.
 */
describe('Analytics — markInternal (AECI-1053)', () => {
  it('sets is_internal = true on the identified person, and nothing else', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('admin-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();

    expect(INTERNAL_PERSON_PROPERTY).toBe('is_internal');
    expect(client.setPersonProperties).toHaveBeenCalledExactlyOnceWith({ is_internal: true });
  });

  it('never rides identify: identify still carries the user id alone', async () => {
    // The trap: identify() sends no $identify when the distinct id is
    // unchanged, so a $set riding it fires once per browser and never reaches
    // an admin identified before this shipped. The tag must be its own call.
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('admin-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();

    expect(client.identify).toHaveBeenCalledExactlyOnceWith('admin-1');
  });

  it('writes the tag after identify, so it lands on the identified person', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.markInternal('admin-1');
    analytics.identify('admin-1');
    TestBed.tick();
    await flush();

    const identifyOrder = client.identify.mock.invocationCallOrder[0];
    const tagOrder = client.setPersonProperties.mock.invocationCallOrder[0];
    expect(identifyOrder).toBeLessThan(tagOrder);
  });

  it('does NOT tag an admin who declined the banner, or sends DNT/GPC', async () => {
    const { analytics, client } = setup({ consent: 'denied' });
    analytics.identify('admin-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();
    expect(client.setPersonProperties).not.toHaveBeenCalled();
  });

  it('tags when consent is granted after the role resolved', async () => {
    const { analytics, client, state } = setup({ consent: 'unknown' });
    analytics.identify('admin-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();
    expect(client.setPersonProperties).not.toHaveBeenCalled();

    state.set('granted');
    TestBed.tick();
    await flush();
    expect(client.setPersonProperties).toHaveBeenCalledExactlyOnceWith({ is_internal: true });
  });

  it('does NOT tag when the id differs from the identified user', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('user-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();
    expect(client.setPersonProperties).not.toHaveBeenCalled();
  });

  it('does NOT tag before any identity is known', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();
    expect(client.setPersonProperties).not.toHaveBeenCalled();
  });

  it('tags once per page load across repeat resolutions', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('admin-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();
    expect(client.setPersonProperties).toHaveBeenCalledTimes(1);
  });

  it('forgets the tag on logout, so the next person on the browser is not tagged', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('admin-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();

    await analytics.resetIdentity();
    analytics.identify('user-2');
    TestBed.tick();
    await flush();

    expect(client.setPersonProperties).toHaveBeenCalledTimes(1);
  });

  it('is a no-op on the server platform', async () => {
    const { analytics, client } = setup({ platform: 'server', consent: 'granted' });
    analytics.identify('admin-1');
    analytics.markInternal('admin-1');
    TestBed.tick();
    await flush();
    expect(client.setPersonProperties).not.toHaveBeenCalled();
  });
});

describe('Analytics — resetIdentity on logout (§AW8)', () => {
  it('resets the client', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    await analytics.resetIdentity();
    expect(client.reset).toHaveBeenCalledTimes(1);
    // Never `reset(true)` — the device id is not the person and survives logout.
    expect(client.reset).toHaveBeenCalledWith();
  });

  it('re-registers the required dimensions, which reset() clears from persistence', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    await analytics.resetIdentity();
    expect(client.register).toHaveBeenCalledWith({ locale: 'en-US', theme: 'light' });
    const resetOrder = client.reset.mock.invocationCallOrder[0];
    const registerOrder = client.register.mock.invocationCallOrder.at(-1) as number;
    expect(resetOrder).toBeLessThan(registerOrder);
  });

  it('forgets the identity, so the next person on the browser is identified afresh', async () => {
    const { analytics, client } = setup({ consent: 'granted' });
    analytics.identify('user-1');
    TestBed.tick();
    await flush();

    await analytics.resetIdentity();

    analytics.identify('user-2');
    TestBed.tick();
    await flush();
    expect(client.identify).toHaveBeenNthCalledWith(1, 'user-1');
    expect(client.identify).toHaveBeenNthCalledWith(2, 'user-2');
  });

  it('keeps the Tier 2 floor: the client is never torn down and events still flow', async () => {
    const { analytics, client, factory } = setup({ consent: 'denied' });
    await analytics.resetIdentity();
    analytics.captureException(new Error('after logout'));
    await flush();
    expect(client.captureException).toHaveBeenCalled();
    // Same client — reset never re-inits.
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('is a no-op on the server platform', async () => {
    const { analytics, client } = setup({ platform: 'server', consent: 'granted' });
    await analytics.resetIdentity();
    expect(client.reset).not.toHaveBeenCalled();
  });
});

describe('Analytics — an email address never reaches PostHog (§2)', () => {
  it('sends no argument containing an "@" across the whole surface', async () => {
    const { analytics, client } = setup({ consent: 'granted' });

    // The whole API a signed-in, vendor-admin visitor can drive. `identify`
    // takes the Supabase user id — the one place an email would be tempting,
    // and the one §2 names explicitly. `search_performed.query` is the single
    // grandfathered free-text property (§2), so it gets a real search term
    // rather than an address; if that term is ever an email it is the visitor's
    // own typing, not something this service put there.
    analytics.identify('4f1a0e3e-0000-4000-8000-000000000001');
    analytics.markInternal('4f1a0e3e-0000-4000-8000-000000000001');
    analytics.groupVendor({ id: 'vendor-1', name: 'Autodesk' });
    analytics.searchPerformed(SEARCH_INPUT);
    analytics.productViewed('prod-1');
    analytics.reviewSubmitted('prod-1');
    analytics.claimRequested({
      target_type: 'vendor',
      slug: 'autodesk',
      request_id: 'req-1',
      confirmation_required: false,
      found_via: null,
    });
    analytics.correctionRequested({ target_type: 'product', slug: 'revit', request_id: 'req-2' });
    analytics.externalLinkClicked({
      destination: 'https://autodesk.com',
      source: 'product_detail',
      owner_vendor_id: 'vendor-1',
      link_origin: 'vendor',
      source_entity_type: 'product',
      source_entity_id: 'prod-1',
      link_purpose: 'website',
    });
    analytics.mailingListSignup({ source: 'mailing_list_band', found_via: null });
    TestBed.tick();
    await flush();
    await analytics.resetIdentity();

    const everySentArgument = [
      ...client.capture.mock.calls,
      ...client.identify.mock.calls,
      ...client.setPersonProperties.mock.calls,
      ...client.group.mock.calls,
      ...client.register.mock.calls,
    ].flat();
    expect(everySentArgument.length).toBeGreaterThan(0);
    expect(JSON.stringify(everySentArgument)).not.toContain('@');
  });
});

// AECI-2208: `onboarding_completed` carries the found-via enum, copied by name.
describe('Analytics — onboarding events copy allowed keys only', () => {
  it('sends found_via and drops the follow-up text and other answers', async () => {
    const { analytics, client } = setup();
    analytics.onboardingCompleted({
      source: 'welcome',
      company_type: 'architect',
      company_size: null,
      primary_role: 'manager',
      audience_count: 2,
      found_via: 'ai_tool',
      // A wider object must not leak through.
      found_via_detail: 'best AEC directory',
      firm_name: 'Acme Studio',
    } as Parameters<typeof analytics.onboardingCompleted>[0]);
    await flush();
    const call = client.capture.mock.calls.find((c) => c[0] === 'onboarding_completed');
    expect(call).toBeDefined();
    const props = call![1] as Record<string, unknown>;
    expect(props).toMatchObject({
      source: 'welcome',
      company_type: 'architect',
      primary_role: 'manager',
      audience_count: 2,
      found_via: 'ai_tool',
    });
    expect(props).not.toHaveProperty('found_via_detail');
    expect(props).not.toHaveProperty('firm_name');
  });
});

// AECI-2218 (MY_STACK_SPEC.md §4.4, §16 A): a My stack event carries counts and
// outcomes only. A caller handing over a wider object, even the whole list, leaks
// no product id, group id or group label.
describe('Analytics — My stack events carry counts only (AECI-2218)', () => {
  const PRODUCT_ID = '00000000-0000-4000-8000-0000000000p1';
  const GROUP_ID = '00000000-0000-4000-8000-0000000000g1';
  const LABEL = 'Preconstruction';
  const wider = {
    item_count: 3,
    group_count: 1,
    product_id: PRODUCT_ID,
    group_id: GROUP_ID,
    label: LABEL,
    items: [{ id: 'i1', group_id: GROUP_ID, product: { id: PRODUCT_ID, name: 'Procore' } }],
    groups: [{ id: GROUP_ID, label: LABEL, position: 0 }],
  };

  it('copies the allowed keys of every stack event and nothing else', async () => {
    const { analytics, client } = setup();
    type AnyInput = never;
    analytics.stackItemAdded({ ...wider, surface: 'product_page', first_save: true } as AnyInput);
    analytics.stackEdited({ ...wider, change: 'group_renamed' } as AnyInput);
    analytics.stackDeleted(wider as AnyInput);
    analytics.stackDownloaded({ ...wider, format: 'csv' } as AnyInput);
    analytics.stackTotalsSwitchChanged({ ...wider, excluded: true } as AnyInput);
    await flush();

    const byName = new Map(
      client.capture.mock.calls.map((c) => [c[0] as string, c[1] as Record<string, unknown>]),
    );
    const strip = (props: Record<string, unknown> | undefined) => {
      const { locale: _l, theme: _t, ...rest } = props ?? {};
      return rest;
    };
    expect(strip(byName.get('stack_item_added'))).toEqual({
      surface: 'product_page',
      first_save: true,
      item_count: 3,
      group_count: 1,
    });
    expect(strip(byName.get('stack_edited'))).toEqual({
      change: 'group_renamed',
      item_count: 3,
      group_count: 1,
    });
    expect(strip(byName.get('stack_deleted'))).toEqual({ item_count: 3, group_count: 1 });
    expect(strip(byName.get('stack_downloaded'))).toEqual({
      format: 'csv',
      item_count: 3,
      group_count: 1,
    });
    expect(strip(byName.get('stack_totals_switch_changed'))).toEqual({ excluded: true });

    const everything = JSON.stringify(client.capture.mock.calls);
    expect(everything).not.toContain(PRODUCT_ID);
    expect(everything).not.toContain(GROUP_ID);
    expect(everything).not.toContain(LABEL);
    expect(everything).not.toContain('Procore');
  });
});

// AECI-2550 (`MY_STACK_SPEC.md` §4.4): the SDK adds the page address to every event, so
// a save on `/products/<slug>` named the product. Every `stack*` method, found by name so
// a new one is covered without editing this test, is run through the `before_send` step
// as the SDK would hand it over: dropped on a page that shows one product, and with no
// product, group or address in it anywhere else.
describe('Analytics — My stack events through the before_send scrub (AECI-2550)', () => {
  const SLUG = 'fixture-procore';
  const PRODUCT_ID = '00000000-0000-4000-8000-000000000062';
  const GROUP_ID = '00000000-0000-4000-8000-0000000000g1';
  const LABEL = 'Field tools';
  const ORIGIN = 'https://staging.aecintegrations.com';
  const wider = {
    item_count: 2,
    group_count: 1,
    surface: 'product_page',
    first_save: true,
    change: 'item_removed',
    format: 'csv',
    enabled: true,
    scope: 'group',
    excluded: true,
    product_id: PRODUCT_ID,
    group_id: GROUP_ID,
    label: LABEL,
    slug: SLUG,
  };

  const stackMethods = Object.getOwnPropertyNames(Analytics.prototype).filter((name) =>
    /^stack[A-Z]/.test(name),
  );

  /** Every stack event the wrapper captures, as posthog-js would build it on `path`. */
  async function sdkEvents(path: string) {
    const { analytics, client } = setup();
    for (const name of stackMethods) {
      (analytics as unknown as Record<string, (input: unknown) => void>)[name](wider);
    }
    await flush();
    // Leave out what the client sends on its own: the consented page view.
    const own = new Set(['$pageview']);
    return client.capture.mock.calls
      .filter(([event]) => !own.has(event as string))
      .map(
        ([event, props]) =>
          ({
            event,
            properties: {
              ...(props as Record<string, unknown>),
              $current_url: `${ORIGIN}${path}`,
              $pathname: path,
              $session_entry_url: `${ORIGIN}/products/${SLUG}`,
              $referrer: `${ORIGIN}/products/${SLUG}`,
            },
          }) as unknown as Parameters<typeof scrubStackEvent>[0],
      );
  }

  it('finds every stack method, and each sends one `stack_` event', async () => {
    expect(stackMethods.length).toBeGreaterThanOrEqual(6);
    const events = await sdkEvents('/account/stack');
    expect(events).toHaveLength(stackMethods.length);
    for (const event of events) expect(event!.event.startsWith('stack_')).toBe(true);
  });

  for (const path of [`/products/${SLUG}`, `/products/${SLUG}/review`]) {
    it(`sends no stack event from ${path}`, async () => {
      for (const event of await sdkEvents(path)) expect(scrubStackEvent(event)).toBeNull();
    });
  }

  for (const path of ['/account/stack', '/account', '/products', '/categories/bim']) {
    it(`from ${path}, sends no product, group or product address`, async () => {
      const kept = (await sdkEvents(path)).map((event) => scrubStackEvent(event));
      expect(kept.every((event) => event !== null)).toBe(true);
      const text = JSON.stringify(kept);
      for (const secret of [SLUG, PRODUCT_ID, GROUP_ID, LABEL, '/products/']) {
        expect(text, secret).not.toContain(secret);
      }
    });
  }
});
