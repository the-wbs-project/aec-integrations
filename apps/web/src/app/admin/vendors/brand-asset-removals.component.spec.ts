/**
 * "Pending brand-asset removals" (AECI-1618). What has to hold: every date comes from the
 * API; a hold and a lift each need a reason; a stale list says so; the empty and failed
 * reads read like the rest of the console.
 *
 * AECI-2549: Hold and Lift hold open in the console's form dialog, never under the row.
 * The overlay renders into the CDK container on `document.body`. It opens on its title,
 * cannot be dismissed while a write is in flight, and announces only once closed.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BrandAssetRemoval } from '@aeci/shared';

import { AdminVendorsApi } from './admin-vendors-api';
import { BrandAssetRemovals } from './brand-asset-removals';

const VENDOR = '00000000-0000-4000-8000-000000000010';

function row(over: Partial<BrandAssetRemoval> = {}): BrandAssetRemoval {
  return {
    vendor_id: VENDOR,
    vendor_slug: 'agave',
    company_name: 'Agave',
    claim_ended_at: '2026-11-01T10:00:00.000Z',
    cause: 'last-seat-revoked',
    hold_at: null,
    limit_at: '2026-11-15T16:00:00.000Z',
    next_run_at: '2026-11-02T16:00:00.000Z',
    affected_rows: [
      {
        entity_type: 'vendor',
        id: VENDOR,
        slug: 'agave',
        name: 'Agave',
        logo_url: 'https://example.com/a.png',
        sourced_logo_url: 'https://example.com/b.png',
      },
      {
        entity_type: 'product',
        id: '00000000-0000-4000-8000-000000000011',
        slug: 'agave-sync',
        name: 'Agave Sync',
        logo_url: 'https://example.com/c.png',
        sourced_logo_url: null,
      },
    ],
    skipped_product_ids: ['00000000-0000-4000-8000-000000000012'],
    ...over,
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

/** The dialog renders into the CDK overlay on `document.body`. */
function dialog(): HTMLElement | null {
  return document.querySelector('[data-testid="brand-asset-hold-dialog"]');
}

function form(): HTMLFormElement | null {
  return document.querySelector<HTMLFormElement>('[data-testid="brand-asset-hold-form"]');
}

function typeReason(value: string): void {
  const box = form()!.querySelector('textarea')!;
  box.value = value;
  box.dispatchEvent(new Event('input'));
}

type Fixture = { detectChanges(): void; whenStable(): Promise<unknown> };

async function render(fixture: Fixture): Promise<void> {
  fixture.detectChanges();
  await settle();
  await fixture.whenStable();
  fixture.detectChanges();
}

async function submit(fixture: Fixture): Promise<void> {
  form()!.dispatchEvent(new Event('submit', { cancelable: true }));
  await render(fixture);
}

async function closed(fixture: Fixture): Promise<void> {
  await closeDelay();
  await render(fixture);
  await render(fixture);
}

const escape = (target: EventTarget) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );

function cleanUp(): void {
  TestBed.resetTestingModule();
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
}

describe('BrandAssetRemovals', () => {
  afterEach(cleanUp);

  async function mount(rows: BrandAssetRemoval[] | Error) {
    const api = {
      listBrandAssetRemovals: vi.fn(async () => {
        if (rows instanceof Error) throw rows;
        return { data: rows };
      }),
      holdBrandAssets: vi.fn(async () => ({ vendor_id: VENDOR, hold_at: '2026-11-02T00:00:00Z' })),
      liftBrandAssetHold: vi.fn(async () => ({ vendor_id: VENDOR, hold_at: null })),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AdminVendorsApi, useValue: api },
      ],
    });
    const fixture = TestBed.createComponent(BrandAssetRemovals);
    const announced: string[] = [];
    fixture.componentInstance.announce.subscribe((m) => announced.push(m));
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await settle();
    await fixture.whenStable();
    return { fixture, api, announced, el: fixture.nativeElement as HTMLElement };
  }

  async function openFirst(fixture: Fixture, el: HTMLElement): Promise<HTMLButtonElement> {
    const opener = el.querySelector<HTMLButtonElement>(`#brand-asset-trigger-${VENDOR}`)!;
    opener.focus();
    opener.click();
    await render(fixture);
    return opener;
  }

  it('lists claim end, cause, rows, next run and the limit from the API', async () => {
    const { el } = await mount([row()]);
    const text = el.querySelector('tbody')!.textContent!;
    expect(text).toContain('Agave');
    expect(text).toContain('Nov 1, 2026');
    expect(text).toContain('Last seat revoked');
    expect(text).toContain('Agave Sync');
    expect(text).toContain('The AECi logo returns');
    expect(text).toContain('The initial tile shows');
    expect(text).toContain('1 co-owned product skipped');
    expect(text).toContain('Nov 2, 2026, 16:00 UTC');
    expect(text).toContain('Nov 15, 2026, 16:00 UTC');
  });

  it('shows an empty line, and a failed read with a retry', async () => {
    const empty = await mount([]);
    expect(empty.el.textContent).toContain('No removals are pending.');
    cleanUp();
    const failed = await mount(new Error('boom'));
    expect(failed.el.querySelector('[role="alert"]')?.textContent).toContain(
      "We couldn't load the pending removals.",
    );
  });

  it('Hold opens a dialog on its title naming the company, with no form under the row (AECI-2549)', async () => {
    const { fixture, el } = await mount([row()]);
    const opener = el.querySelector<HTMLButtonElement>(`#brand-asset-trigger-${VENDOR}`)!;
    expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
    expect(opener.hasAttribute('aria-expanded')).toBe(false);
    await openFirst(fixture, el);
    const d = dialog()!;
    expect(d.querySelector('h2')!.textContent!.trim()).toBe('Hold the removal');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Agave');
    expect(form()).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
  });

  it('refuses a hold with no reason and sends nothing', async () => {
    const { fixture, el, api } = await mount([row()]);
    await openFirst(fixture, el);
    await submit(fixture);
    expect(api.holdBrandAssets).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('Write a reason first.');
  });

  it('holds with a reason, closes, then announces and reloads the list', async () => {
    const { fixture, el, api, announced } = await mount([row()]);
    await openFirst(fixture, el);
    typeReason('Counsel asked us to wait.');
    await submit(fixture);
    expect(api.holdBrandAssets).toHaveBeenCalledWith(VENDOR, 'Counsel asked us to wait.', '');
    // The page's region speaks once the dialog has closed, not before.
    expect(announced).toEqual([]);
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(api.listBrandAssetRemovals).toHaveBeenCalledTimes(2);
    expect(announced).toEqual(['Removal held.']);
  });

  it('a held row offers a lift, which also takes a reason', async () => {
    const { fixture, el, api } = await mount([row({ hold_at: '2026-11-01T12:00:00.000Z' })]);
    expect(el.querySelector('tbody')!.textContent).toContain('Held since Nov 1, 2026');
    await openFirst(fixture, el);
    expect(dialog()!.querySelector('h2')!.textContent!.trim()).toBe('Lift the hold');
    typeReason('Counsel cleared it.');
    await submit(fixture);
    expect(api.liftBrandAssetHold).toHaveBeenCalledWith(VENDOR, 'Counsel cleared it.', '');
  });

  it('a 409 keeps the dialog open with its reason', async () => {
    const { fixture, el, api } = await mount([row()]);
    api.holdBrandAssets.mockRejectedValueOnce(
      new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'BRAND_ASSETS_NOT_PENDING' } },
      }),
    );
    await openFirst(fixture, el);
    typeReason('Counsel asked us to wait.');
    await submit(fixture);
    await closeDelay();
    expect(dialog()).not.toBeNull();
    expect(form()!.querySelector('[role="alert"]')?.textContent).toContain('no removal pending');
    expect(form()!.querySelector('textarea')!.value).toBe('Counsel asked us to wait.');
  });
});

describe('BrandAssetRemovals focus (AECI-2112, AECI-2549)', () => {
  afterEach(cleanUp);

  async function mountWith(api: Record<string, ReturnType<typeof vi.fn>>) {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AdminVendorsApi, useValue: api },
      ],
    });
    const fixture = TestBed.createComponent(BrandAssetRemovals);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await settle();
    await fixture.whenStable();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  async function open(fixture: Fixture, el: HTMLElement): Promise<void> {
    const opener = el.querySelector<HTMLButtonElement>(`#brand-asset-trigger-${VENDOR}`)!;
    opener.focus();
    opener.click();
    await render(fixture);
  }

  it('Escape closes the dialog and returns focus to Hold', async () => {
    const { fixture, el } = await mountWith({
      listBrandAssetRemovals: vi.fn(async () => ({ data: [row()] })),
      holdBrandAssets: vi.fn(),
      liftBrandAssetHold: vi.fn(),
    });
    await open(fixture, el);
    escape(form()!.querySelector('textarea')!);
    await closed(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe(`brand-asset-trigger-${VENDOR}`);
  });

  it('cannot be dismissed while the hold is in flight', async () => {
    let resolve!: (v: unknown) => void;
    const { fixture, el } = await mountWith({
      listBrandAssetRemovals: vi.fn(async () => ({ data: [row()] })),
      holdBrandAssets: vi.fn(() => new Promise((r) => (resolve = r))),
      liftBrandAssetHold: vi.fn(),
    });
    await open(fixture, el);
    typeReason('Counsel asked us to wait.');
    await submit(fixture);
    expect(dialog()!.getAttribute('aria-busy')).toBe('true');
    escape(form()!.querySelector('textarea')!);
    await closed(fixture);
    expect(dialog()).not.toBeNull();
    resolve({ vendor_id: VENDOR, hold_at: '2026-11-02T00:00:00Z' });
    await render(fixture);
    await closed(fixture);
    expect(dialog()).toBeNull();
  });

  it('after a hold, focus returns to the row button, now Lift hold', async () => {
    let held = false;
    const { fixture, el } = await mountWith({
      listBrandAssetRemovals: vi.fn(async () => ({
        data: [row(held ? { hold_at: '2026-11-02T00:00:00.000Z' } : {})],
      })),
      holdBrandAssets: vi.fn(async () => {
        held = true;
        return { vendor_id: VENDOR, hold_at: '2026-11-02T00:00:00Z' };
      }),
      liftBrandAssetHold: vi.fn(),
    });
    await open(fixture, el);
    typeReason('Counsel asked us to wait.');
    await submit(fixture);
    await closed(fixture);
    const trigger = el.querySelector<HTMLButtonElement>(`#brand-asset-trigger-${VENDOR}`)!;
    expect(trigger.textContent!.trim()).toBe('Lift hold');
    expect(document.activeElement).toBe(trigger);
  });

  it('a refused hold keeps the dialog open and moves focus to its message', async () => {
    const { fixture, el } = await mountWith({
      listBrandAssetRemovals: vi.fn(async () => ({ data: [row()] })),
      holdBrandAssets: vi.fn(async () => {
        throw new Error('boom');
      }),
      liftBrandAssetHold: vi.fn(),
    });
    await open(fixture, el);
    typeReason('Counsel asked us to wait.');
    await submit(fixture);
    await render(fixture);
    expect(dialog()).not.toBeNull();
    expect(document.activeElement?.id).toBe(`brand-asset-failed-${VENDOR}`);
  });
});
