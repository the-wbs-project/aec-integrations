/**
 * AECI-2218: "Add to my stack" in the product hero. It must render nothing until the
 * browser knows a signed-in reader whose list the API serves, so the cached product
 * page is the same for everyone (`MY_STACK_SPEC.md` §4.5).
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyStackResponse } from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AuthService } from '../../auth/auth.service';
import { AccountApi } from '../account-api';
import { StackSaveButton } from './stack-save-button';
import { MY_STACK_ON } from './my-stack-flag';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';

function stack(productIds: string[] = []): MyStackResponse {
  return {
    items: productIds.map((id, n) => ({
      id: `item-${n}`,
      group_id: null,
      added_at: '2026-12-01T00:00:00.000Z',
      product: { id, name: `P${n}`, slug: `p${n}`, logo_url: null, listed: true },
    })),
    groups: [],
    settings: { excluded_from_totals: false, notice_seen_at: null },
    limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function setup(opts: {
  signedIn?: boolean;
  getStack?: () => Promise<MyStackResponse>;
  addStackItem?: () => Promise<MyStackResponse>;
}) {
  const api = {
    getStack: vi.fn(opts.getStack ?? (async () => stack())),
    addStackItem: vi.fn(opts.addStackItem ?? (async () => stack([PRODUCT_ID]))),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      // AECI-2474: the tier switch on, as on local dev and staging.
      { provide: MY_STACK_ON, useValue: true },
      provideRouter([]),
      {
        provide: AuthService,
        useValue: {
          isConfigured: () => true,
          isSignedIn: vi.fn(async () => opts.signedIn ?? true),
        },
      },
      { provide: AccountApi, useValue: api },
      { provide: Analytics, useValue: { stackItemAdded: vi.fn() } },
    ],
  });
  const fixture = TestBed.createComponent(StackSaveButton);
  fixture.componentRef.setInput('productId', PRODUCT_ID);
  return { fixture, api, el: fixture.nativeElement as HTMLElement };
}

async function hydrate(fixture: ReturnType<typeof setup>['fixture']): Promise<void> {
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  await fixture.whenStable();
}

describe('StackSaveButton (AECI-2218)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('renders nothing before hydration', () => {
    const { fixture, el, api } = setup({});
    fixture.detectChanges();

    expect(el.innerHTML.replace(/<!--.*?-->/g, '').trim()).toBe('');
    expect(api.getStack).not.toHaveBeenCalled();
  });

  it('renders nothing for a signed-out reader, and reads no list', async () => {
    const { fixture, el, api } = setup({ signedIn: false });
    await hydrate(fixture);

    expect(el.querySelector('[data-testid="stack-save"]')).toBeNull();
    expect(api.getStack).not.toHaveBeenCalled();
  });

  it('renders nothing when the API answers 404 (the switch is off)', async () => {
    const { fixture, el } = setup({
      getStack: async () => {
        throw new HttpErrorResponse({ status: 404 });
      },
    });
    await hydrate(fixture);

    expect(el.querySelector('[data-testid="stack-save"]')).toBeNull();
  });

  it('offers "Add to my stack" to a signed-in reader, and saves on click', async () => {
    const { fixture, el, api } = setup({});
    await hydrate(fixture);

    const button = el.querySelector<HTMLButtonElement>('[data-testid="stack-save-button"]');
    expect(button?.textContent).toContain('Add to my stack');
    button!.click();
    await hydrate(fixture);

    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
    expect(el.textContent).toContain('In your stack');
    expect(el.querySelector('[data-testid="stack-save-status"]')?.textContent).toContain(
      'Saved to your stack.',
    );
  });

  it('shows "In your stack" for a product already saved', async () => {
    const { fixture, el } = setup({ getStack: async () => stack([PRODUCT_ID]) });
    await hydrate(fixture);

    expect(el.querySelector('[data-testid="stack-save-button"]')).toBeNull();
    expect(el.textContent).toContain('In your stack');
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/account/stack');
  });
});
