/**
 * AECI-941: the admin vendor page's Insights tab, over the live reads.
 *
 * What these pin:
 *   1. It mounts the shared page in operator mode and reads
 *      `GET /api/admin/vendors/:id/performance` with the URL's filters.
 *   2. A filter change is written back to the URL with `?tab=` kept (merge) and no
 *      history entry. A malformed URL value is dropped, not sent.
 *   3. The CSV export and the suggestions are not built yet: the page says so instead
 *      of rendering a broken link or an empty block.
 *   4. A failed read shows the page's retry, and the retry reads again.
 *   5. The vendor page keeps its one live region: the report forwards to it.
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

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

  it('says the CSV and the suggestions are not available yet', async () => {
    const { el, http, fixture } = await mount({ tab: 'insights' });
    // The reader returns no suggestions today.
    http
      .expectOne((r) => r.url.startsWith(BASE))
      .flush({ ...performanceFixtureResponse('default', 'operator'), suggestions: [] });
    await settle(fixture);
    expect(el.querySelector('[data-perf-csv]')).toBeNull();
    expect(el.querySelector('[data-perf-csv-unavailable]')).not.toBeNull();
    expect(el.querySelector('[data-perf-block="suggestions-unavailable"]')).not.toBeNull();
  });

  it('shows the retry when the read fails, and reads again on retry', async () => {
    const { el, http, fixture } = await mount({ tab: 'insights' });
    http
      .expectOne((r) => r.url.startsWith(BASE))
      .flush({ error: 'boom' }, { status: 500, statusText: 'Server Error' });
    await settle(fixture);
    const failed = el.querySelector('[data-perf-failed="report"]');
    expect(failed).not.toBeNull();
    failed!.querySelector<HTMLButtonElement>('button')!.click();
    await settle(fixture);
    http.expectOne((r) => r.url.startsWith(BASE));
  });

  it('forwards the report announcements to the vendor page', async () => {
    const { announced, http, fixture } = await mount({ tab: 'insights' });
    await answer(http, fixture);
    await flush(80);
    expect(announced.length).toBeGreaterThan(0);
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
