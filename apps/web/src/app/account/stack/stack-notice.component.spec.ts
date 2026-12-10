/**
 * AECI-2218: the My stack first-save notice (`docs/MY_STACK_SPEC.md` §6, §16 A).
 *
 * The required pin: the notice names the vendor total and links the Privacy Policy.
 * Also that it shows only on the surface that saved, has no tick box or accept button,
 * and stamps `notice-seen` only once it has rendered.
 */
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { StackSurface } from '../../analytics/analytics';
import { MyStackStore } from './my-stack-store';
import { STACK_PRIVACY_FRAGMENT, StackNotice } from './stack-notice';
import { MY_STACK_ON } from './my-stack-flag';

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function setup(shown: StackSurface | null, surface: StackSurface = 'product_page') {
  const store = {
    noticeSurface: signal<StackSurface | null>(shown),
    markNoticeSeen: vi.fn(async () => undefined),
    clearNotice: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      // AECI-2474: the tier switch on, as on local dev and staging.
      { provide: MY_STACK_ON, useValue: true },
      provideRouter([]),
      { provide: MyStackStore, useValue: store },
    ],
  });
  const fixture = TestBed.createComponent(StackNotice);
  fixture.componentRef.setInput('surface', surface);
  return { fixture, store, el: fixture.nativeElement as HTMLElement };
}

describe('StackNotice (AECI-2218, MY_STACK_SPEC.md §6)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('names the vendor total: paid plan, monthly, a range, never below 5, never who', async () => {
    const { fixture, el } = setup('product_page');
    fixture.detectChanges();
    await fixture.whenStable();

    const total = el.querySelector('[data-testid="stack-notice-total"]')?.textContent ?? '';
    const text = total.replace(/\s+/g, ' ');
    expect(text).toContain('Vendors on a paid plan may see a monthly total');
    expect(text).toContain('how many accounts list each of their own products');
    expect(text).toContain('only as a range');
    expect(text).toContain('never when fewer than 5 accounts list the product');
    expect(text).toContain('never with who they are');
  });

  it('names who sees the list, the filtering, and the account-page switch', async () => {
    const { fixture, el } = setup('product_page');
    fixture.detectChanges();
    await fixture.whenStable();

    const text = (el.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('Only you see your stack.');
    expect(text).toContain('filter and annotate the directory for you');
    expect(text).toContain('has a switch that leaves your stack out of those totals');
    const account = [...el.querySelectorAll('a')].find(
      (a) => a.textContent?.trim() === 'account page',
    );
    expect(account?.getAttribute('href')).toBe('/account#my-stack');
  });

  it('links the Privacy Policy section on the stack', async () => {
    const { fixture, el } = setup('product_page');
    fixture.detectChanges();
    await fixture.whenStable();

    const link = el.querySelector<HTMLAnchorElement>('[data-testid="stack-notice-policy"]');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe(`/legal/privacy#${STACK_PRIVACY_FRAGMENT}`);
    expect(link!.textContent).toContain('Saved software list');
    expect(link!.textContent).toContain('Privacy Policy');
  });

  it('is a notice, not consent: no tick box and no button', async () => {
    const { fixture, el } = setup('product_page');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('[data-testid="stack-notice"]')).not.toBeNull();
    expect(el.querySelector('input')).toBeNull();
    expect(el.querySelector('button')).toBeNull();
  });

  it('stamps notice-seen once it has rendered', async () => {
    const { fixture, store } = setup('product_page');
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();

    expect(store.markNoticeSeen).toHaveBeenCalled();
  });

  it('renders nothing, and stamps nothing, for a save on another surface', async () => {
    const { fixture, store, el } = setup('stack_page', 'product_page');
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();

    expect(el.querySelector('[data-testid="stack-notice"]')).toBeNull();
    expect(store.markNoticeSeen).not.toHaveBeenCalled();
  });

  it('clears the notice when its surface is left', async () => {
    const { fixture, store } = setup('product_page');
    fixture.detectChanges();
    fixture.destroy();

    expect(store.clearNotice).toHaveBeenCalledWith('product_page');
  });
});
