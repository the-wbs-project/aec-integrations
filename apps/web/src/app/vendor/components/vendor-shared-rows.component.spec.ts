import { provideHttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VendorProduct, VendorSharedIntegrationsResponse } from '@aeci/shared';

import { VendorApi } from '../vendor-api';
import { showsDataTab } from '../vendor-capabilities';
import { VENDOR_ME_FIXTURE, VENDOR_SHARED_ROWS_FIXTURE } from '../vendor-fixtures';
import { VendorSharedRows } from './vendor-shared-rows';

/**
 * `VendorSharedRows` (AECI-2345, `STAGE_1_5_SPEC.md` §14.7b): the lane's count and the
 * calm warning for each shared row the module's own row hid.
 */
const MODULE: VendorProduct = VENDOR_ME_FIXTURE.products[1];
const [PROCORE, BLUEBEAM] = VENDOR_SHARED_ROWS_FIXTURE.map(({ hiddenBy: _h, ...row }) => row);

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

describe('VendorSharedRows', () => {
  let getSharedIntegrations: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getSharedIntegrations = vi.fn();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        { provide: VendorApi, useValue: { getSharedIntegrations } as Partial<VendorApi> },
      ],
    });
  });
  afterEach(() => vi.restoreAllMocks());

  async function render(response: VendorSharedIntegrationsResponse) {
    getSharedIntegrations.mockResolvedValue(response);
    const fixture = TestBed.createComponent(VendorSharedRows);
    fixture.componentRef.setInput('product', MODULE);
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const platform = MODULE.module_of!;

  it('names each hidden row, the record it is filed on and both pair pages', async () => {
    const el = await render({
      platform,
      shown: [PROCORE!],
      hidden: [{ ...BLUEBEAM!, hidden_by_integration_id: '00000000-0000-4000-8000-000000005320' }],
      preview: null,
    });
    expect(getSharedIntegrations).toHaveBeenCalledWith(MODULE.id);
    expect(el.querySelector('[data-testid="shared-rows-count"]')?.textContent).toContain(
      '1 integration shows on your product page under "Through Summit Model Coordination".',
    );
    const notice = el.querySelector('[data-testid="shared-rows-hidden"]')!;
    expect(notice.querySelector('h2')?.textContent?.trim()).toBe('Hidden by your own integrations');
    // Calm: the portal notice, never an alert.
    expect(notice.getAttribute('role')).toBeNull();
    const item = notice.querySelector('[data-testid="shared-rows-hidden-item"]')!;
    expect(item.textContent).toContain('Bluebeam Revu');
    expect(item.textContent).toContain('filed on Summit Model Coordination');
    const hrefs = Array.from(item.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([
      '/products/summit-model-coordination/integrations/bluebeam-revu',
      `/products/${MODULE.slug}/integrations/bluebeam-revu`,
    ]);
  });

  it('names the connector of a hidden connector-delivered pair (AECI-2407)', async () => {
    const el = await render({
      platform,
      shown: [PROCORE!],
      hidden: [
        {
          ...BLUEBEAM!,
          via: {
            id: '00000000-0000-4000-8000-000000005314',
            slug: 'agave-erp-sync',
            name: 'Agave ERP Sync',
          },
          hidden_by_integration_id: '00000000-0000-4000-8000-000000005320',
        },
      ],
      preview: null,
    });
    const item = el.querySelector('[data-testid="shared-rows-hidden-item"]')!;
    expect(item.textContent).toContain(
      'is hidden because your own row with this partner through Agave ERP Sync shows instead.',
    );
  });

  it('shows no warning when nothing is hidden, and nothing at all off a family', async () => {
    let el = await render({ platform, shown: [], hidden: [], preview: null });
    expect(el.querySelector('[data-testid="shared-rows-hidden"]')).toBeNull();
    expect(el.textContent).toContain('0 integrations show');
    el = await render({ platform: null, shown: [], hidden: [], preview: null });
    expect(el.textContent?.trim()).toBe('');
  });
});

describe('showsDataTab', () => {
  it('shows on a family product, and on a lone product that still stores a list', () => {
    expect(showsDataTab({ module_of: { id: 'x' }, modules: [], data_object_slugs: [] })).toBe(true);
    expect(showsDataTab({ module_of: null, modules: [], data_object_slugs: ['rfis'] })).toBe(true);
    expect(showsDataTab({ module_of: null, modules: [], data_object_slugs: [] })).toBe(false);
  });
});
