import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VendorProduct } from '@aeci/shared';

import { VendorApi } from '../vendor-api';
import { VENDOR_DATA_OBJECTS_FIXTURE, VENDOR_ME_FIXTURE } from '../vendor-fixtures';
import { VendorPortalStore } from '../vendor-portal-store';
import { VendorProductDataEditor } from './vendor-product-data-editor';

/**
 * `VendorProductDataEditor` (AECI-2345, `STAGE_1_5_SPEC.md` §14.7). Pinned: the
 * vocabulary renders A to Z; a module's picker leaves out its platform's list and
 * says so; nothing writes until Save; Save sends the whole list in one PATCH; a
 * §14.7 refusal shows its own message; a seat without the capability reads only.
 */
const PLATFORM: VendorProduct = VENDOR_ME_FIXTURE.products[0];
const MODULE: VendorProduct = VENDOR_ME_FIXTURE.products[1];

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

describe('VendorProductDataEditor', () => {
  let updateProduct: ReturnType<typeof vi.fn>;
  let getDataObjects: ReturnType<typeof vi.fn>;
  let getSharedIntegrations: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    updateProduct = vi.fn();
    getDataObjects = vi.fn().mockResolvedValue({ data_objects: [...VENDOR_DATA_OBJECTS_FIXTURE] });
    getSharedIntegrations = vi.fn();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        {
          provide: VendorApi,
          useValue: {
            updateProduct,
            getDataObjects,
            getSharedIntegrations,
          } as Partial<VendorApi>,
        },
        VendorPortalStore,
      ],
    });
  });

  afterEach(() => vi.restoreAllMocks());

  async function create(
    product: VendorProduct,
  ): Promise<ComponentFixture<VendorProductDataEditor>> {
    const fixture = TestBed.createComponent(VendorProductDataEditor);
    fixture.componentRef.setInput('product', product);
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();
    return fixture;
  }

  const el = (f: ComponentFixture<VendorProductDataEditor>) => f.nativeElement as HTMLElement;
  const rowNames = (f: ComponentFixture<VendorProductDataEditor>) =>
    Array.from(el(f).querySelectorAll('fieldset label span.font-semibold')).map((s) =>
      s.textContent?.trim(),
    );
  const box = (f: ComponentFixture<VendorProductDataEditor>, name: string) => {
    const label = Array.from(el(f).querySelectorAll('fieldset label')).find((l) =>
      l.textContent?.includes(name),
    );
    return label?.querySelector('input') as HTMLInputElement;
  };
  const save = (f: ComponentFixture<VendorProductDataEditor>) =>
    el(f).querySelector('button[type="submit"]') as HTMLButtonElement;

  it("lists the vocabulary A to Z on a module, without its platform's list", async () => {
    const f = await create(MODULE);
    expect(rowNames(f)).toEqual(['Drawings', 'Punch Lists', 'RFIs', 'Submittals']);
    expect(el(f).querySelector('[data-testid="data-platform-shared"]')?.textContent).toContain(
      'Documents, Models',
    );
    expect(box(f, 'RFIs').checked).toBe(true);
    expect(box(f, 'Drawings').checked).toBe(false);
  });

  it("offers every term on a platform's own list", async () => {
    const f = await create(PLATFORM);
    expect(rowNames(f)).toEqual([
      'Documents',
      'Drawings',
      'Models',
      'Punch Lists',
      'RFIs',
      'Submittals',
    ]);
    expect(el(f).querySelector('[data-testid="data-platform-shared"]')).toBeNull();
  });

  it('stays clean until a box changes, then saves the whole list in one PATCH', async () => {
    const f = await create(MODULE);
    expect(save(f).disabled).toBe(true);

    box(f, 'Drawings').click();
    f.detectChanges();
    expect(save(f).disabled).toBe(false);

    updateProduct.mockResolvedValue({
      product: { ...MODULE, data_object_slugs: ['drawings', 'punch-lists', 'rfis'] },
    });
    save(f).click();
    await flush();
    f.detectChanges();

    expect(updateProduct).toHaveBeenCalledTimes(1);
    expect(updateProduct).toHaveBeenCalledWith(MODULE.id, {
      data_object_slugs: ['drawings', 'punch-lists', 'rfis'],
    });
    expect(save(f).disabled).toBe(true);
  });

  it('names a platform-wide refusal rather than a generic failure', async () => {
    const f = await create(MODULE);
    box(f, 'Drawings').click();
    f.detectChanges();
    updateProduct.mockRejectedValue(
      new HttpErrorResponse({
        status: 400,
        error: {
          error: {
            code: 'VALIDATION_FAILED',
            field: 'data_object_slugs',
            details: { reason: 'platform_wide', slugs: ['drawings'] },
          },
        },
      }),
    );
    save(f).click();
    await flush();
    f.detectChanges();
    expect(el(f).querySelector('[role="alert"]')?.textContent).toContain(
      'shares some of this data with every product',
    );
  });

  it('previews what a staged list adds to and drops from the lane, before Save (AECI-2345)', async () => {
    const acumatica = {
      id: '00000000-0000-4000-8000-000000005303',
      name: 'Summit Model Coordination ↔ Acumatica',
      filed_on: MODULE.module_of!,
      partner: { id: '00000000-0000-4000-8000-000000005313', slug: 'acumatica', name: 'Acumatica' },
      data_objects: [{ slug: 'drawings', name: 'Drawings' }],
    };
    getSharedIntegrations.mockResolvedValue({
      platform: MODULE.module_of,
      shown: [],
      hidden: [],
      preview: {
        data_object_slugs: ['drawings', 'punch-lists', 'rfis'],
        added: [acumatica],
        removed: [],
      },
    });
    const f = await create(MODULE);
    expect(el(f).querySelector('[data-testid="data-preview"]')).toBeNull();

    box(f, 'Drawings').click();
    f.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 450));
    await flush();
    f.detectChanges();

    expect(getSharedIntegrations).toHaveBeenCalledWith(MODULE.id, [
      'drawings',
      'punch-lists',
      'rfis',
    ]);
    expect(updateProduct).not.toHaveBeenCalled();
    const preview = el(f).querySelector('[data-testid="data-preview"]')!;
    expect(preview.textContent).toContain(
      'If you save this list, under "Through Summit Model Coordination" on your product page:',
    );
    expect(preview.querySelector('[data-testid="data-preview-added"]')?.textContent).toContain(
      'Acumatica, from the integration filed on Summit Model Coordination',
    );
  });

  it('drops a preview still in flight when the vendor reverts to the saved list', async () => {
    let answer!: (value: unknown) => void;
    getSharedIntegrations.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const f = await create(MODULE);

    box(f, 'Drawings').click();
    f.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(getSharedIntegrations).toHaveBeenCalledTimes(1);

    // Back to the saved list, then the old answer lands.
    box(f, 'Drawings').click();
    f.detectChanges();
    answer({
      platform: MODULE.module_of,
      shown: [],
      hidden: [],
      preview: { data_object_slugs: ['drawings'], added: [], removed: [] },
    });
    await flush();
    f.detectChanges();

    const editor = f.componentInstance as unknown as { preview: () => unknown };
    expect(editor.preview()).toBeNull();
    expect(el(f).querySelector('[data-testid="data-preview"]')).toBeNull();
  });

  it('asks for no preview on a platform', async () => {
    const f = await create(PLATFORM);
    box(f, 'Drawings').click();
    f.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(getSharedIntegrations).not.toHaveBeenCalled();
  });

  it('reads only when the plan lacks product.listing.edit', async () => {
    const f = await create({ ...MODULE, plan: { ...MODULE.plan, capabilities: [] } });
    expect(box(f, 'RFIs').disabled).toBe(true);
    expect(save(f)).toBeNull();
    expect(el(f).querySelector('[data-testid="data-locked-reason"]')).not.toBeNull();
  });

  it('reads only while AECi has locked the list, and says why (AECI-2353)', async () => {
    const reason = 'The vendor documentation lists RFIs only.';
    const f = await create({
      ...MODULE,
      locked_fields: [{ field: 'data_object_slugs', reason, set_at: '2026-12-04T00:00:00.000Z' }],
    });
    expect(box(f, 'RFIs').disabled).toBe(true);
    expect(save(f)).toBeNull();
    // Not the plan note: the seat can edit, AECi locked the list.
    expect(el(f).querySelector('[data-testid="data-locked-reason"]')).toBeNull();
    expect(el(f).textContent).toContain(reason);
    const fieldset = el(f).querySelector('fieldset')!;
    expect(fieldset.getAttribute('aria-describedby')).toContain('-aeci');
  });
});
