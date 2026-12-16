/**
 * AECI-2218, rebuilt to option B by AECI-2508: the My stack first-save notice
 * (`docs/MY_STACK_SPEC.md` §6, §16 A, mock-ups 1e and 2).
 *
 * The required pin: the notice names the vendor total and links the Privacy Policy.
 * It also names the other three items of §6, holds the totals control, says nothing
 * about a "switch", is a notice and not consent, stamps `notice-seen` only once it has
 * rendered, and stays until "Got it".
 */
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StackSettings } from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AccountApi } from '../account-api';
import { MyStackStore } from './my-stack-store';
import { STACK_PRIVACY_FRAGMENT, StackNotice } from './stack-notice';
import { MY_STACK_ON } from './my-stack-flag';

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function setup(open: boolean, tone: 'default' | 'on-brand' = 'on-brand') {
  const noticeOpen = signal(open);
  const store = {
    noticeOpen,
    settings: signal<StackSettings | null>({
      excluded_from_totals: false,
      notice_seen_at: null,
    }),
    markNoticeSeen: vi.fn(async () => undefined),
    dismissNotice: vi.fn(() => noticeOpen.set(false)),
    write: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      // AECI-2474: the tier switch on, as on local dev and staging.
      { provide: MY_STACK_ON, useValue: true },
      provideRouter([]),
      { provide: MyStackStore, useValue: store },
      { provide: AccountApi, useValue: {} },
      { provide: Analytics, useValue: {} },
    ],
  });
  const fixture = TestBed.createComponent(StackNotice);
  fixture.componentRef.setInput('surface', 'product_page');
  fixture.componentRef.setInput('tone', tone);
  return { fixture, store, el: fixture.nativeElement as HTMLElement };
}

async function render(fixture: ReturnType<typeof setup>['fixture']): Promise<void> {
  fixture.detectChanges();
  await fixture.whenStable();
}

const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ');

describe('StackNotice (AECI-2508, MY_STACK_SPEC.md §6, option B)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => document.getElementById('main')?.remove());

  it('names the vendor total: paid plan, monthly, a range, never below 5, never who', async () => {
    const { fixture, el } = setup(true);
    await render(fixture);

    const total = text(el.querySelector('[data-testid="stack-notice-total"]'));
    expect(total).toContain('Vendors on a paid plan may see a monthly range');
    expect(total).toContain('how many accounts list each of their products');
    expect(total).toContain('never for fewer than 5 accounts');
    expect(total).toContain('never who');
  });

  it('names who sees the list and what we use it for', async () => {
    const { fixture, el } = setup(true);
    await render(fixture);

    const all = text(el);
    expect(all).toContain('Only you see your stack.');
    expect(all).toContain('We use it to show what works with your software.');
  });

  it('holds the control that leaves the totals, and no longer says "switch"', async () => {
    const { fixture, el } = setup(true);
    await render(fixture);

    const control = el.querySelector('aec-stack-totals-control');
    expect(control).not.toBeNull();
    expect(text(control)).toContain('Your stack counts toward vendor totals.');
    expect(text(control)).toContain('Leave me out');
    // Mock-up 1e: the sentence and the button, without the long help text.
    expect(text(control)).not.toContain('This applies from the next monthly total.');
    expect(text(el).toLowerCase()).not.toContain('switch');
  });

  // AECI-2476: on the stack page the Privacy card holds the control, so the notice
  // names where it is instead of a second copy. It still names all five items of §6.
  it('on the stack page, points to the Privacy card instead of holding the control', async () => {
    const { fixture, el } = setup(true, 'default');
    fixture.componentRef.setInput('surface', 'stack_page');
    fixture.componentRef.setInput('holdsControl', false);
    await render(fixture);

    expect(el.querySelector('aec-stack-totals-control')).toBeNull();
    expect(text(el.querySelector('[data-testid="stack-notice-control-pointer"]')).trim()).toBe(
      'You can leave the totals under Privacy on this page.',
    );
    const all = text(el);
    // Items 1 and 2.
    expect(all).toContain('Only you see your stack.');
    expect(all).toContain('We use it to show what works with your software.');
    // Item 3.
    expect(all).toContain('never for fewer than 5 accounts and never who');
    // Item 5.
    expect(el.querySelector('[data-testid="stack-notice-policy"]')).not.toBeNull();
    // No direction word that a layout could make false.
    expect(all).not.toMatch(/\b(below|above|beside|left|right)\b/);
  });

  it('links the Privacy Policy section on the stack as "Privacy details"', async () => {
    const { fixture, el } = setup(true);
    await render(fixture);

    const link = el.querySelector<HTMLAnchorElement>('[data-testid="stack-notice-policy"]');
    expect(link?.getAttribute('href')).toBe(`/legal/privacy#${STACK_PRIVACY_FRAGMENT}`);
    expect(link?.textContent?.trim()).toBe('Privacy details');
  });

  it('is a notice, not consent: no tick box, and "Got it" only closes it', async () => {
    const { fixture, el, store } = setup(true);
    await render(fixture);

    expect(el.querySelector('input')).toBeNull();
    const gotIt = el.querySelector<HTMLButtonElement>('[data-testid="stack-notice-dismiss"]');
    expect(gotIt?.textContent?.trim()).toBe('Got it');
    gotIt!.click();
    await render(fixture);

    expect(store.dismissNotice).toHaveBeenCalledTimes(1);
    expect(store.write).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="stack-notice"]')).toBeNull();
  });

  it('tells its host when "Got it" is pressed, and keeps focus on the page', async () => {
    const main = document.createElement('main');
    main.id = 'main';
    main.tabIndex = -1;
    document.body.appendChild(main);
    const { fixture, el } = setup(true);
    const dismissed = vi.fn();
    fixture.componentInstance.dismissed.subscribe(dismissed);
    await render(fixture);
    const gotIt = el.querySelector<HTMLButtonElement>('[data-testid="stack-notice-dismiss"]')!;
    gotIt.focus();
    gotIt.click();
    await render(fixture);
    await settle();

    expect(dismissed).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(main);
  });

  it('stamps notice-seen once it has rendered', async () => {
    const { fixture, store } = setup(true);
    await render(fixture);
    await settle();

    expect(store.markNoticeSeen).toHaveBeenCalled();
  });

  it('renders nothing, and stamps nothing, while the store has no notice open', async () => {
    const { fixture, store, el } = setup(false);
    await render(fixture);
    await settle();

    expect(el.querySelector('[data-testid="stack-notice"]')).toBeNull();
    expect(store.markNoticeSeen).not.toHaveBeenCalled();
  });

  it('stays open when its surface is left: leaving does not close it', async () => {
    const { fixture, store } = setup(true);
    await render(fixture);
    fixture.destroy();

    expect(store.dismissNotice).not.toHaveBeenCalled();
    expect(store.noticeOpen()).toBe(true);
  });

  it('draws the white-page tone under the stack page list', async () => {
    const { fixture, el } = setup(true, 'default');
    await render(fixture);

    const panel = el.querySelector('[data-testid="stack-notice"]');
    expect(panel?.className).toContain('bg-(--surface-sunken)');
    expect(
      el.querySelector('[data-testid="stack-notice-dismiss"]')?.getAttribute('data-variant'),
    ).toBe('secondary');
  });
});
