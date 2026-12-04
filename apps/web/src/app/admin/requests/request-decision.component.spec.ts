/**
 * AECI-1950: the one decision panel of `/admin/requests` (`ADMIN_PANEL_SPEC.md`
 * §5.17a) and its tab set. The three section specs pin each section's wiring. This
 * file pins the pieces' own rules: a blocked opener, the busy confirm, Escape inside
 * an open list, the parent's refusal, and a tab press that changes nothing.
 */
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import {
  RequestDecision,
  type RequestDecisionChoice,
  type RequestDecisionOption,
} from './request-decision';
import { RequestStatusTabs, type RequestTab } from './request-status-tabs';

const OPTIONS: readonly RequestDecisionOption[] = [
  {
    key: 'approve',
    kind: 'accept',
    label: 'Approve',
    formLabel: 'Approve the thing',
    summary: 'It is approved.',
    confirmLabel: 'Confirm approve',
    busyLabel: 'Approving…',
  },
  {
    key: 'blocked',
    kind: 'accept',
    label: 'Blocked',
    formLabel: 'Blocked',
    summary: 'Never shown.',
    confirmLabel: 'Never',
    busyLabel: 'Never',
    disabled: true,
  },
  {
    key: 'noted',
    kind: 'accept',
    label: 'Noted',
    formLabel: 'Accept with a note',
    summary: 'It is accepted, with a note.',
    confirmLabel: 'Confirm noted',
    busyLabel: 'Noting…',
    note: { label: 'Note to the sender (optional)', hint: 'Emailed to the sender.' },
  },
  {
    key: 'decline',
    kind: 'decline',
    label: 'Decline',
    formLabel: 'Decline the thing',
    summary: 'It is declined.',
    confirmLabel: 'Confirm decline',
    busyLabel: 'Declining…',
  },
];

@Component({
  imports: [RequestDecision, RequestStatusTabs],
  template: `
    <p id="row-name">The thing</p>
    <aec-request-decision
      idBase="row-1"
      describedBy="row-name"
      [options]="options"
      reasonHint="Who sees it."
      [reasonMaxLength]="500"
      [busy]="busy()"
      [error]="error()"
      (confirmed)="choices.push($event)"
    >
      <input data-testid="picker" aria-expanded="true" />
    </aec-request-decision>
    <aec-request-status-tabs labelId="tabs-label" [value]="tab()" (changed)="tabs.push($event)" />
  `,
})
class Host {
  readonly options = OPTIONS;
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly tab = signal<RequestTab>('open');
  readonly choices: RequestDecisionChoice[] = [];
  readonly tabs: RequestTab[] = [];
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

async function setup() {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  const fixture = TestBed.createComponent(Host);
  const el = fixture.nativeElement as HTMLElement;
  document.body.appendChild(el);
  await render(fixture);
  return { fixture, el, host: fixture.componentInstance };
}

async function render(fixture: ComponentFixture<unknown>): Promise<void> {
  fixture.detectChanges();
  await settle();
  fixture.detectChanges();
}

const opener = (el: HTMLElement, key: string) =>
  el.querySelector<HTMLButtonElement>(`[data-decision="${key}"]`)!;

describe('RequestDecision', () => {
  it('blocks a disabled opener and opens no panel from it', async () => {
    const { fixture, el } = await setup();
    expect(opener(el, 'blocked').disabled).toBe(true);
    opener(el, 'blocked').click();
    await render(fixture);
    expect(el.querySelector('form')).toBeNull();
    el.remove();
  });

  it('describes every opener and the confirm by the row name, and names the panel', async () => {
    const { fixture, el } = await setup();
    expect(opener(el, 'approve').getAttribute('aria-describedby')).toBe('row-name');
    opener(el, 'approve').click();
    await render(fixture);
    const form = el.querySelector('form')!;
    expect(form.getAttribute('aria-label')).toBe('Approve the thing');
    expect(
      el
        .querySelector('[data-testid="request-decision-confirm"]')!
        .getAttribute('aria-describedby'),
    ).toBe('row-name');
    el.remove();
  });

  it('emits an accept with an empty reason, and reads the busy label while busy', async () => {
    const { fixture, el, host } = await setup();
    opener(el, 'approve').click();
    await render(fixture);
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(host.choices).toEqual([{ key: 'approve', reason: '' }]);
    host.busy.set(true);
    await render(fixture);
    const confirm = el.querySelector<HTMLButtonElement>(
      '[data-testid="request-decision-confirm"]',
    )!;
    expect(confirm.textContent?.trim()).toBe('Approving…');
    expect(el.querySelector('form')!.getAttribute('aria-busy')).toBe('true');
    // Busy: a second submit and Cancel do nothing.
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(host.choices).toHaveLength(1);
    el.remove();
  });

  it('offers an optional note on an accept that asks for one (AECI-1948)', async () => {
    const { fixture, el, host } = await setup();
    opener(el, 'approve').click();
    await render(fixture);
    // A plain accept has no field at all.
    expect(el.querySelector('textarea')).toBeNull();
    [...el.querySelectorAll<HTMLButtonElement>('form button')]
      .find((b) => b.textContent?.trim() === 'Cancel')!
      .click();
    await render(fixture);

    opener(el, 'noted').click();
    await render(fixture);
    const note = el.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(el.querySelector(`label[for="${note.id}"]`)?.textContent?.trim()).toBe(
      'Note to the sender (optional)',
    );
    expect(note.hasAttribute('aria-required')).toBe(false);
    expect(note.getAttribute('aria-describedby')).toBe('row-1-summary row-1-reason-hint');
    expect(el.querySelector('#row-1-reason-hint')?.textContent).toBe('Emailed to the sender.');
    // The summary takes focus, as on every accept: the consequence comes first.
    expect(document.activeElement?.id).toBe('row-1-summary');
    // Empty is allowed: no refusal, and the note is ''.
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(host.choices).toEqual([{ key: 'noted', reason: '' }]);
    note.value = '  Fixed.  ';
    note.dispatchEvent(new Event('input'));
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(host.choices[1]).toEqual({ key: 'noted', reason: 'Fixed.' });
    el.remove();
  });

  it('leaves Escape to an open list inside the panel', async () => {
    const { fixture, el } = await setup();
    opener(el, 'approve').click();
    await render(fixture);
    el.querySelector('[data-testid="picker"]')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await render(fixture);
    expect(el.querySelector('form')).not.toBeNull();
    el.remove();
  });

  it("shows the parent's refusal in the panel and adds it to the reason's description", async () => {
    const { fixture, el, host } = await setup();
    opener(el, 'decline').click();
    await render(fixture);
    host.error.set('Something went wrong. Please try again.');
    await render(fixture);
    expect(el.querySelector('[role="alert"]')?.id).toBe('row-1-error');
    expect(el.querySelector('textarea')!.getAttribute('aria-describedby')).toBe(
      'row-1-summary row-1-reason-hint row-1-error',
    );
    expect(el.querySelector('textarea')!.getAttribute('maxlength')).toBe('500');
    el.remove();
  });
});

describe('RequestStatusTabs', () => {
  it('offers Open, Accepted and Declined, and emits only a change', async () => {
    const { el, host } = await setup();
    const group = el.querySelector('[role="group"]')!;
    expect(group.getAttribute('aria-labelledby')).toBe('tabs-label');
    expect(el.querySelector('#tabs-label')?.textContent?.trim()).toBe('Status');
    const buttons = [...group.querySelectorAll('button')];
    // No In review tab unless the section asks for it (AECI-1948).
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['Open', 'Accepted', 'Declined']);
    expect(buttons[0]!.getAttribute('aria-pressed')).toBe('true');
    buttons[0]!.click();
    buttons[2]!.click();
    expect(host.tabs).toEqual(['declined']);
    el.remove();
  });
});

describe('RequestStatusTabs with In review (AECI-1948)', () => {
  @Component({
    imports: [RequestStatusTabs],
    template: `<aec-request-status-tabs
      labelId="tabs-label"
      [value]="tab()"
      [inReview]="true"
      (changed)="tabs.push($event)"
    />`,
  })
  class InReviewHost {
    readonly tab = signal<RequestTab>('open');
    readonly tabs: RequestTab[] = [];
  }

  it('adds In review after Open and emits it', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(InReviewHost);
    await render(fixture);
    const el = fixture.nativeElement as HTMLElement;
    const buttons = [...el.querySelectorAll('[role="group"] button')] as HTMLButtonElement[];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      'Open',
      'In review',
      'Accepted',
      'Declined',
    ]);
    buttons[1]!.click();
    expect(fixture.componentInstance.tabs).toEqual(['in_review']);
  });
});
