/**
 * AECI-2501: the vendor-totals control (`docs/MY_STACK_SPEC.md` §6, mock-up 6a).
 *
 * A sentence and a button, not a switch. Pins both states' copy, the save, the rollback
 * on a failure with its visible error, the visible polite status, and the accessible
 * wiring: the sentence and the help text describe the button, which keeps focus while
 * it saves.
 */
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyStackResponse, StackSettings } from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AccountApi } from '../account-api';
import { MyStackStore } from './my-stack-store';
import { StackTotalsControl } from './stack-totals-control';

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function response(excluded: boolean): MyStackResponse {
  return {
    items: [],
    groups: [],
    settings: { excluded_from_totals: excluded, notice_seen_at: null },
    limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
  };
}

function setup(initial: StackSettings | null, write?: () => Promise<MyStackResponse>) {
  const settings = signal<StackSettings | null>(initial);
  let release: (() => void) | null = null;
  const store = {
    settings,
    write: vi.fn(async (call: () => Promise<MyStackResponse>) => {
      const res = await call();
      settings.set(res.settings);
      return res;
    }),
  };
  const api = {
    updateStackSettings: vi.fn(
      write ??
        ((next: boolean) =>
          new Promise<MyStackResponse>((resolve) => {
            release = () => resolve(response(next));
          })),
    ),
  };
  const analytics = { stackTotalsSwitchChanged: vi.fn() };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: MyStackStore, useValue: store },
      { provide: AccountApi, useValue: api },
      { provide: Analytics, useValue: analytics },
    ],
  });
  const fixture = TestBed.createComponent(StackTotalsControl);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const q = (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const text = (id: string) => (q(id)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return {
    fixture,
    el,
    q,
    text,
    store,
    api,
    analytics,
    settings,
    release: () => release?.(),
  };
}

describe('StackTotalsControl (AECI-2501, MY_STACK_SPEC.md §6)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('renders nothing until the store has the list', () => {
    const { el } = setup(null);
    expect(el.querySelector('[data-testid="stack-totals"]')).toBeNull();
  });

  it('says the default, counted, with "Leave me out" and the help text', () => {
    const { text, q } = setup({ excluded_from_totals: false, notice_seen_at: null });
    expect(text('stack-totals-state')).toBe('Your stack counts toward vendor totals.');
    expect(text('stack-totals-button')).toBe('Leave me out');
    expect(q('stack-totals')!.textContent!.replace(/\s+/g, ' ')).toContain(
      'Vendors on a paid plan may see roughly how many accounts list each of their products. They never see who. This applies from the next monthly total.',
    );
    // A plain button, not a switch.
    expect(q('stack-totals-button')!.getAttribute('role')).toBeNull();
    expect(q('stack-totals-button')!.hasAttribute('aria-checked')).toBe(false);
  });

  it('says the left-out state with "Count me in"', () => {
    const { text } = setup({ excluded_from_totals: true, notice_seen_at: null });
    expect(text('stack-totals-state')).toBe('Your stack is left out of vendor totals.');
    expect(text('stack-totals-button')).toBe('Count me in');
  });

  it('describes the button by the state sentence and the help text', () => {
    const { q, el } = setup({ excluded_from_totals: false, notice_seen_at: null });
    const ids = q('stack-totals-button')!.getAttribute('aria-describedby')!.split(' ');
    expect(ids).toHaveLength(2);
    expect(el.querySelector(`#${ids[0]}`)).toBe(q('stack-totals-state'));
    expect(el.querySelector(`#${ids[1]}`)?.textContent).toContain('They never see who.');
    const status = q('stack-totals-status')!;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
  });

  it('changes at once, shows "Saving…", then saves and says so', async () => {
    const t = setup({ excluded_from_totals: false, notice_seen_at: null });
    t.q('stack-totals-button')!.click();
    t.fixture.detectChanges();
    expect(t.text('stack-totals-state')).toBe('Your stack is left out of vendor totals.');
    expect(t.text('stack-totals-button')).toBe('Count me in');
    expect(t.text('stack-totals-status')).toBe('Saving…');
    expect(t.q('stack-totals-button')!.getAttribute('aria-disabled')).toBe('true');

    // A second press while saving does nothing.
    t.q('stack-totals-button')!.click();
    expect(t.api.updateStackSettings).toHaveBeenCalledTimes(1);
    expect(t.api.updateStackSettings).toHaveBeenCalledWith(true);

    t.release();
    await settle();
    t.fixture.detectChanges();
    expect(t.text('stack-totals-status')).toBe(
      'Saved. Your stack is left out from the next monthly total.',
    );
    expect(t.q('stack-totals-button')!.getAttribute('aria-disabled')).toBeNull();
    expect(t.analytics.stackTotalsSwitchChanged).toHaveBeenCalledWith({ excluded: true });
    expect(t.q('stack-totals-error')).toBeNull();
  });

  it('counts the stack in again', async () => {
    const t = setup({ excluded_from_totals: true, notice_seen_at: null }, async () =>
      response(false),
    );
    t.q('stack-totals-button')!.click();
    await settle();
    t.fixture.detectChanges();
    expect(t.text('stack-totals-state')).toBe('Your stack counts toward vendor totals.');
    expect(t.text('stack-totals-status')).toBe(
      'Saved. Your stack counts from the next monthly total.',
    );
    expect(t.api.updateStackSettings).toHaveBeenCalledWith(false);
  });

  it('puts the state back and shows an error when the save fails', async () => {
    const t = setup({ excluded_from_totals: false, notice_seen_at: null }, async () => {
      throw new Error('offline');
    });
    t.q('stack-totals-button')!.click();
    await settle();
    t.fixture.detectChanges();
    expect(t.text('stack-totals-state')).toBe('Your stack counts toward vendor totals.');
    expect(t.text('stack-totals-button')).toBe('Leave me out');
    expect(t.text('stack-totals-status')).toBe('');
    const error = t.q('stack-totals-error')!;
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('Could not save. Your setting has not changed.');
    expect(t.analytics.stackTotalsSwitchChanged).not.toHaveBeenCalled();
  });

  it('follows the stored setting when another copy of the control saves it', () => {
    const t = setup({ excluded_from_totals: false, notice_seen_at: null });
    t.settings.set({ excluded_from_totals: true, notice_seen_at: null });
    t.fixture.detectChanges();
    expect(t.text('stack-totals-state')).toBe('Your stack is left out of vendor totals.');
  });

  it('gives each copy its own ids', () => {
    const t = setup({ excluded_from_totals: false, notice_seen_at: null });
    const second = TestBed.createComponent(StackTotalsControl);
    second.detectChanges();
    const a = t.q('stack-totals-state')!.id;
    const b = (second.nativeElement as HTMLElement).querySelector(
      '[data-testid="stack-totals-state"]',
    )!.id;
    expect(a).not.toBe(b);
  });

  // AECI-2508: inside the first-save notice, on the Forest hero, without the help text.
  it('in the notice: on-brand, no help text, the sentence alone describes the button', () => {
    const { fixture, q } = setup({ excluded_from_totals: false, notice_seen_at: null });
    fixture.componentRef.setInput('tone', 'on-brand');
    fixture.componentRef.setInput('showHelp', false);
    fixture.detectChanges();

    expect(q('stack-totals')!.textContent).not.toContain('This applies from the next monthly');
    const button = q('stack-totals-button')!;
    expect(button.getAttribute('data-variant')).toBe('on-brand-secondary');
    expect(button.getAttribute('aria-describedby')).toBe(q('stack-totals-state')!.id);
    expect(q('stack-totals-state')!.className).toContain('text-(--text-on-brand)');
  });
});
