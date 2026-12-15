/**
 * AECI-941: the admin vendor page's Insights tab.
 *
 * What these pin:
 *   1. It mounts the shared page in operator mode, on sample data, with a line saying so.
 *   2. The filters live in the URL: `from`, `to` and `product` are read on mount, and a
 *      filter change is written back with `?tab=` kept (merge) and no history entry.
 *   3. A malformed URL value is dropped, not sent.
 *   4. The vendor page keeps its one live region: the report forwards to it.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { PerformancePage } from '../../performance/performance-page';
import { ADMIN_PERFORMANCE_USES_SAMPLE_DATA } from './admin-performance-source';
import { AdminVendorInsights, performanceQueryFromParams } from './admin-vendor-insights';

const flush = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const PRODUCT = '00000000-0000-4000-8000-000000000001';

async function mount(params: Record<string, string>) {
  const params$ = new BehaviorSubject(convertToParamMap(params));
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: params$.value }, queryParamMap: params$ },
      },
    ],
  });
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(AdminVendorInsights);
  fixture.componentRef.setInput('vendorId', 'vendor-1');
  fixture.componentRef.setInput('vendorName', 'Acme Field');
  const announced: string[] = [];
  fixture.componentInstance.announce.subscribe((m) => announced.push(m));
  for (let i = 0; i < 4; i++) {
    fixture.detectChanges();
    await fixture.whenStable();
    await flush();
  }
  fixture.detectChanges();
  return { fixture, navigate, announced, el: fixture.nativeElement as HTMLElement };
}

describe('AdminVendorInsights', () => {
  it('shows the operator page on sample data, and says so', async () => {
    expect(ADMIN_PERFORMANCE_USES_SAMPLE_DATA).toBe(true);
    const { el } = await mount({ tab: 'insights' });
    expect(el.querySelector('[data-insights-sample]')).not.toBeNull();
    expect(el.querySelector('[data-mode="operator"]')).not.toBeNull();
    expect(el.querySelector('[data-perf-operator-banner]')?.textContent).toContain('Acme Field');
    expect(el.querySelector('[role="status"]')).toBeNull();
  });

  it('reads the filters from the URL', async () => {
    const { fixture } = await mount({
      tab: 'insights',
      from: '2026-11-01',
      to: '2026-11-07',
      product: PRODUCT,
    });
    const page = fixture.debugElement.children
      .map((c) => c.componentInstance)
      .find((c) => c instanceof PerformancePage) as PerformancePage;
    expect(page.query()).toEqual({ from: '2026-11-01', to: '2026-11-07', product: PRODUCT });
  });

  it('writes a filter change back to the URL, keeping the tab and adding no history', async () => {
    const { el, navigate } = await mount({ tab: 'insights' });
    const seven = [...el.querySelectorAll<HTMLButtonElement>('aec-perf-scope button')].find((b) =>
      b.textContent?.includes('7 days'),
    );
    expect(seven).toBeDefined();
    seven!.click();
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    const [, extras] = navigate.mock.calls[0];
    expect(extras).toMatchObject({ queryParamsHandling: 'merge', replaceUrl: true });
    expect(extras?.queryParams).toMatchObject({
      from: '2026-12-03',
      to: '2026-12-09',
      product: null,
    });
  });

  it('forwards the report announcements to the vendor page', async () => {
    const { announced } = await mount({ tab: 'insights' });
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
