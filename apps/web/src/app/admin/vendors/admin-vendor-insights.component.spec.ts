/**
 * AECI-941: the admin vendor page's Insights tab, over the live reads.
 *
 * What these pin:
 *   1. It mounts the shared page in operator mode and reads
 *      `GET /api/admin/vendors/:id/performance` with the URL's filters.
 *   2. A filter change is written back to the URL with `?tab=` kept (merge) and no
 *      history entry. A malformed URL value is dropped, not sent.
 *   3. "Download CSV" links to the export read with the same filters, and the
 *      suggestions render as plain text (operator difference 3).
 *   4. A failed read shows the page's retry, and the retry reads again.
 *   5. The vendor page keeps its one live region: the report forwards to it.
 *   6. The composition panel (PENDING RULING 2026-12-15) reads nothing until opened,
 *      then reads `/performance/composition` with the page's filters, and retries.
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { VendorPerformanceCompositionResponseSchema } from '@aeci/shared/api/vendor-performance';

import { performanceFixtureResponse } from '../../performance/performance-fixtures';
import { AdminVendorInsights, performanceQueryFromParams } from './admin-vendor-insights';

const flush = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const VENDOR = 'vendor-1';
const BASE = `/api/admin/vendors/${VENDOR}/performance`;
const PRODUCT = '00000000-0000-4000-8000-000000000001';

async function settle(fixture: ComponentFixture<AdminVendorInsights>, rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    fixture.detectChanges();
    await fixture.whenStable();
    await flush();
  }
  fixture.detectChanges();
}

async function mount(params: Record<string, string>) {
  const params$ = new BehaviorSubject(convertToParamMap(params));
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: params$.value }, queryParamMap: params$ },
      },
    ],
  });
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(AdminVendorInsights);
  fixture.componentRef.setInput('vendorId', VENDOR);
  fixture.componentRef.setInput('vendorName', 'Acme Field');
  const announced: string[] = [];
  fixture.componentInstance.announce.subscribe((m) => announced.push(m));
  await settle(fixture);
  return { fixture, navigate, announced, http, el: fixture.nativeElement as HTMLElement };
}

/** Answers the one pending summary read with the operator fixture. */
async function answer(http: HttpTestingController, fixture: ComponentFixture<AdminVendorInsights>) {
  const req = http.expectOne((r) => r.url.startsWith(BASE) && !r.url.includes('/performance/'));
  req.flush(performanceFixtureResponse('default', 'operator'));
  await settle(fixture);
  return req;
}

describe('AdminVendorInsights', () => {
  it('reads the live summary in operator mode, with no sample-data line', async () => {
    const { el, http, fixture } = await mount({ tab: 'insights' });
    const req = await answer(http, fixture);
    expect(req.request.url).toBe(BASE);
    expect(el.querySelector('[data-mode="operator"]')).not.toBeNull();
    expect(el.querySelector('[data-insights-sample]')).toBeNull();
    expect(el.querySelector('[data-perf-operator-banner]')?.textContent).toContain('Acme Field');
    expect(el.querySelector('[role="status"]')).toBeNull();
  });

  it('sends the URL filters with the read', async () => {
    const { http } = await mount({
      tab: 'insights',
      from: '2026-11-01',
      to: '2026-11-07',
      product: PRODUCT,
    });
    const req = http.expectOne((r) => r.url.startsWith(BASE));
    expect(req.request.url).toBe(`${BASE}?from=2026-11-01&to=2026-11-07&product=${PRODUCT}`);
  });

  it('writes a filter change back to the URL, keeping the tab and adding no history', async () => {
    const { el, navigate, http, fixture } = await mount({ tab: 'insights' });
    await answer(http, fixture);
    const seven = [...el.querySelectorAll<HTMLButtonElement>('aec-perf-scope button')].find((b) =>
      b.textContent?.includes('7 days'),
    );
    expect(seven).toBeDefined();
    seven!.click();
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    const [, extras] = navigate.mock.calls[0]!;
    expect(extras).toMatchObject({ queryParamsHandling: 'merge', replaceUrl: true });
    expect(extras?.queryParams).toMatchObject({ product: null });
    expect(extras?.queryParams?.['from']).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('links the CSV to the export read and shows the suggestions as plain text', async () => {
    const { el, http, fixture } = await mount({
      tab: 'insights',
      from: '2026-11-01',
      to: '2026-11-07',
    });
    http
      .expectOne((r) => r.url.startsWith(BASE))
      .flush(performanceFixtureResponse('default', 'operator'));
    await settle(fixture);
    expect(el.querySelector('[data-perf-csv]')?.getAttribute('href')).toBe(
      `${BASE}/export?from=2026-11-01&to=2026-11-07`,
    );
    const list = el.querySelector('[data-perf-block="suggestions"]');
    expect(list?.querySelectorAll('[data-suggestion]').length).toBeGreaterThan(0);
    expect(list?.querySelector('a')).toBeNull();
    expect(list?.querySelector('[data-suggestion-plain]')).not.toBeNull();
  });

  it('shows the retry when the read fails, and reads again on retry', async () => {
    const { el, http, fixture } = await mount({ tab: 'insights' });
    http
      .expectOne((r) => r.url.startsWith(BASE))
      .flush({ error: 'boom' }, { status: 500, statusText: 'Server Error' });
    await settle(fixture);
    const failed = el.querySelector('[data-perf-failed="report"]');
    expect(failed).not.toBeNull();
    // A server failure is not a session problem, so the page does not say it is.
    expect(failed!.querySelector('p')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'The report did not load.',
    );
    failed!.querySelector<HTMLButtonElement>('button')!.click();
    await settle(fixture);
    http.expectOne((r) => r.url.startsWith(BASE));
  });

  for (const status of [401, 403]) {
    it(`names the session only when the read is refused with ${status}`, async () => {
      const { el, http, fixture } = await mount({ tab: 'insights' });
      http
        .expectOne((r) => r.url.startsWith(BASE))
        .flush({ error: 'no' }, { status, statusText: 'Refused' });
      await settle(fixture);
      const failed = el.querySelector('[data-perf-failed="report"]');
      expect(failed!.querySelector('p')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'The report did not load. Your session may have expired.',
      );
      expect(failed!.querySelector('button')?.textContent?.trim()).toBe('Try again');
    });
  }

  it('forwards the report announcements to the vendor page', async () => {
    const { announced, http, fixture } = await mount({ tab: 'insights' });
    await answer(http, fixture);
    await flush(80);
    expect(announced.length).toBeGreaterThan(0);
  });
});

const COMPOSITION = {
  floor_mode: 'operator',
  window: {
    from: '2026-11-01',
    to: '2026-11-02',
    days: 2,
    timezone: 'UTC',
    previous: { from: '2026-10-30', to: '2026-10-31' },
  },
  candidates: 10,
  reasons: [
    { reason: 'counted', rows: 7, arrival: 6, spa: 1 },
    { reason: 'internal', rows: 1, arrival: 1, spa: 0 },
    { reason: 'owner_visit', rows: 1, arrival: 1, spa: 0 },
    { reason: 'identified_automation', rows: 1, arrival: 1, spa: 0 },
    { reason: 'suspected_automation', rows: 0, arrival: 0, spa: 0 },
  ],
  navigation: { arrival: 9, spa: 1 },
  days: [
    {
      day: '2026-11-01',
      version: 'tc-1',
      browser_with_human_evidence: 4,
      unresolved: 1,
      unclassified: 0,
      unclassified_day: 0,
    },
    {
      day: '2026-11-02',
      version: null,
      browser_with_human_evidence: 0,
      unresolved: 0,
      unclassified: 0,
      unclassified_day: 2,
    },
  ],
  totals: { browser_with_human_evidence: 4, unresolved: 1, unclassified: 0, unclassified_day: 2 },
  classified_days: 1,
  unclassified_days: 1,
  versions: [{ version: 'tc-1', first_day: '2026-11-01', last_day: '2026-11-01', days: 1 }],
  notes: [
    {
      code: 'classification_is_heuristic',
      severity: 'info',
      message: 'Automation classes are a heuristic judgement about requests, not a verdict.',
    },
    {
      code: 'days_unclassified',
      severity: 'info',
      message: 'UNTRANSLATED OPERATOR MESSAGE',
      params: { days: 1, days_with_views: 2 },
    },
  ],
};

it('the composition fixture is a valid response', () => {
  expect(VendorPerformanceCompositionResponseSchema.safeParse(COMPOSITION).success).toBe(true);
});

describe('AdminVendorInsights composition panel (PENDING RULING 2026-12-15)', () => {
  it('reads nothing until opened, then reads with the page filters', async () => {
    const { el, http, fixture } = await mount({ tab: 'insights', product: PRODUCT });
    http.expectOne((r) => r.url.startsWith(BASE) && !r.url.includes('/performance/'));
    http.expectNone((r) => r.url.includes('/composition'));
    const panel = el.querySelector('[data-composition]');
    expect(panel?.textContent).toContain('Operator only.');
    panel!.querySelector<HTMLButtonElement>('[data-composition-open]')!.click();
    await settle(fixture);
    const req = http.expectOne((r) => r.url.includes('/composition'));
    expect(req.request.url).toBe(`${BASE}/composition?product=${PRODUCT}`);
    req.flush(COMPOSITION);
    await settle(fixture);
    expect(panel!.querySelector('[data-reason="counted"]')?.textContent).toContain('7');
    expect(panel!.querySelector('[data-composition-candidates]')?.textContent).toContain('10');
    expect(panel!.querySelector('[data-class="unclassified_day"]')?.textContent).toContain('2');
    expect(panel!.querySelector('[data-composition-days]')?.textContent).toContain('tc-1');
    // The notes render through the console's one note renderer, localized from the code.
    expect(panel!.querySelector('aec-admin-notes')?.textContent).toContain(
      '1 of the 2 days with counted views',
    );
    expect(panel!.textContent).not.toContain('UNTRANSLATED OPERATOR MESSAGE');
  });

  it('shows a retry when the composition fails, and reads again', async () => {
    const { el, http, fixture } = await mount({ tab: 'insights' });
    http.expectOne((r) => r.url.startsWith(BASE) && !r.url.includes('/performance/'));
    el.querySelector<HTMLButtonElement>('[data-composition-open]')!.click();
    await settle(fixture);
    http
      .expectOne((r) => r.url.includes('/composition'))
      .flush({ error: 'boom' }, { status: 500, statusText: 'Server Error' });
    await settle(fixture);
    const error = el.querySelector('[data-composition-error]');
    expect(error?.getAttribute('role')).toBe('alert');
    error!.querySelector('button')!.click();
    await settle(fixture);
    http.expectOne((r) => r.url.includes('/composition'));
  });
});

describe('performanceQueryFromParams', () => {
  const read = (p: Record<string, string>) => performanceQueryFromParams((k) => p[k] ?? null);

  it('keeps a well-formed range and product', () => {
    expect(read({ from: '2026-11-01', to: '2026-11-07', product: PRODUCT })).toEqual({
      from: '2026-11-01',
      to: '2026-11-07',
      product: PRODUCT,
    });
  });

  it('drops half a range, a reversed range and a malformed product', () => {
    expect(read({ from: '2026-11-01' })).toEqual({});
    expect(read({ from: '2026-11-07', to: '2026-11-01' })).toEqual({});
    expect(read({ product: 'not-a-uuid' })).toEqual({});
  });
});
