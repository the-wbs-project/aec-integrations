/**
 * AECI-2218: `/account/stack` (`docs/MY_STACK_SPEC.md` §4 to §6, §11.1).
 *
 * Pins: the list renders by group; a product that left the catalog shows "No longer
 * listed" with no link; the switch off (404) shows "not found"; group wording never
 * suggests an office or a location (§5); removing an item sends counts only.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyStackResponse } from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AccountApi } from '../account-api';
import { MyStackPage } from './my-stack-page';
import { MY_STACK_ON } from './my-stack-flag';

const GROUP_ID = 'group-1';

function stack(overrides: Partial<MyStackResponse> = {}): MyStackResponse {
  return {
    items: [
      {
        id: 'item-1',
        group_id: GROUP_ID,
        added_at: '2026-12-01T00:00:00.000Z',
        product: { id: 'p1', name: 'Procore', slug: 'procore', logo_url: null, listed: true },
      },
      {
        id: 'item-2',
        group_id: null,
        added_at: '2026-12-01T00:00:00.000Z',
        product: { id: 'p2', name: 'Gone Tool', slug: null, logo_url: null, listed: false },
      },
    ],
    groups: [{ id: GROUP_ID, label: 'Preconstruction', position: 0 }],
    settings: { excluded_from_totals: false, notice_seen_at: '2026-12-01T00:00:00.000Z' },
    limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
    ...overrides,
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function setup(api: Partial<Record<keyof AccountApi, unknown>>) {
  const analytics = {
    stackItemAdded: vi.fn(),
    stackEdited: vi.fn(),
    stackDeleted: vi.fn(),
    stackDownloaded: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      // AECI-2474: the tier switch on, as on local dev and staging.
      { provide: MY_STACK_ON, useValue: true },
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      {
        provide: AccountApi,
        useValue: {
          stackExportUrl: (f: string) => `/api/account/stack/export?format=${f}`,
          searchProducts: vi.fn(async () => ({ data: [] })),
          ...api,
        },
      },
      { provide: Analytics, useValue: analytics },
    ],
  });
  const fixture = TestBed.createComponent(MyStackPage);
  return { fixture, analytics, el: fixture.nativeElement as HTMLElement };
}

async function render(fixture: ReturnType<typeof setup>['fixture']): Promise<void> {
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  await fixture.whenStable();
}

describe('MyStackPage (AECI-2218)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lists products under their groups, then "No group"', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);

    const groups = [...el.querySelectorAll('[data-testid="stack-group"] h3')].map((h) =>
      h.textContent?.trim(),
    );
    expect(groups).toEqual(['Preconstruction', 'No group']);
    expect(el.querySelector('[data-testid="stack-count"]')?.textContent).toContain('2 of 200');
    const link = [...el.querySelectorAll('a')].find((a) => a.textContent?.trim() === 'Procore');
    expect(link?.getAttribute('href')).toBe('/products/procore');
  });

  it('shows a product that left the catalog as "No longer listed", with no link', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);

    const row = [...el.querySelectorAll('[data-testid="stack-item"]')].find((li) =>
      li.textContent?.includes('Gone Tool'),
    );
    expect(row?.textContent).toContain('No longer listed');
    const links = [...(row?.querySelectorAll('a') ?? [])].filter((a) =>
      a.textContent?.includes('Gone Tool'),
    );
    expect(links).toHaveLength(0);
  });

  it('shows "not found" when the API answers 404 (the switch is off)', async () => {
    const { fixture, el } = setup({
      getStack: vi.fn(async () => {
        throw new HttpErrorResponse({ status: 404 });
      }),
    });
    await render(fixture);

    expect(el.querySelector('aec-not-found')).not.toBeNull();
    expect(el.textContent).not.toContain('My stack');
  });

  it('words groups as general groups, never an office or a location (§5)', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);

    const hint = el.querySelector('#stack-new-group-hint')?.textContent ?? '';
    expect(hint).toContain('Preconstruction');
    expect(hint).toContain('Field tools');
    const text = (el.textContent ?? '').toLowerCase();
    for (const word of ['office', 'location', 'branch']) {
      expect(text).not.toContain(word);
    }
  });

  it('removes an item and sends counts only to analytics', async () => {
    const after = stack({ items: stack().items.slice(0, 1) });
    const removeStackItem = vi.fn(async () => after);
    const { fixture, el, analytics } = setup({
      getStack: vi.fn(async () => stack()),
      removeStackItem,
    });
    await render(fixture);

    const row = [...el.querySelectorAll('[data-testid="stack-item"]')].find((li) =>
      li.textContent?.includes('Gone Tool'),
    );
    row?.querySelector<HTMLButtonElement>('[data-testid="stack-item-remove"]')?.click();
    await render(fixture);

    expect(removeStackItem).toHaveBeenCalledWith('item-2');
    expect(analytics.stackEdited).toHaveBeenCalledWith({
      change: 'item_removed',
      item_count: 1,
      group_count: 1,
    });
    expect(el.querySelector('[data-testid="stack-live"]')?.textContent).toContain(
      'Removed Gone Tool from your stack.',
    );
  });
});
