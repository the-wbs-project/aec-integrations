/**
 * AECI-1950: the one decision of `/admin/requests` (`ADMIN_PANEL_SPEC.md` §5.17a) and
 * its tab set. AECI-2483 split it: `RequestDecision` is the row's openers and
 * `RequestDecisionPanel` is the body of the section's dialog. The four section specs
 * pin each section's dialog wiring. This file pins the pieces' own rules: a blocked
 * opener, the busy confirm, the reason rules, Escape inside an open list, the
 * section's refusal, and a tab press that changes nothing.
 */
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import {
  RequestDecision,
  type RequestDecisionChoice,
  type RequestDecisionOption,
} from './request-decision';
import { RequestDecisionPanel } from './request-decision-panel';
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
    key: 'required',
    kind: 'accept',
    label: 'Required',
    formLabel: 'Accept with a reason',
    summary: 'It is accepted, with a reason.',
    confirmLabel: 'Confirm required',
    busyLabel: 'Requiring…',
    note: { label: 'Reason shown to the vendors', hint: 'The owner reads it.', required: true },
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
  imports: [RequestDecision, RequestDecisionPanel, RequestStatusTabs],
  template: `
    <p id="row-name">The thing</p>
    <aec-request-decision
      idBase="row-1"
      describedBy="row-name"
      [options]="options"
      (opened)="opened.push($event)"
    />
    @if (option(); as o) {
      <aec-request-decision-panel
        idBase="row-1"
        [option]="o"
        reasonHint="Who sees it."
        [reasonMaxLength]="500"
        [busy]="busy()"
        [error]="error()"
        (confirmed)="choices.push($event)"
        (cancelled)="cancels = cancels + 1"
      >
        <input data-testid="picker" aria-expanded="true" />
      </aec-request-decision-panel>
    }
    <aec-request-status-tabs labelId="tabs-label" [value]="tab()" (changed)="tabs.push($event)" />
  `,
})
class Host {
  readonly options = OPTIONS;
  readonly option = signal<RequestDecisionOption | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly tab = signal<RequestTab>('open');
  readonly opened: string[] = [];
  readonly choices: RequestDecisionChoice[] = [];
  readonly tabs: RequestTab[] = [];
  cancels = 0;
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

/** Render the panel for one option, as the section's dialog body would. */
async function showPanel(fixture: ComponentFixture<Host>, key: string): Promise<HTMLFormElement> {
  fixture.componentInstance.option.set(OPTIONS.find((o) => o.key === key)!);
  await render(fixture);
  return (fixture.nativeElement as HTMLElement).querySelector('form')!;
}

const opener = (el: HTMLElement, key: string) =>
  el.querySelector<HTMLButtonElement>(`[data-decision="${key}"]`)!;
const submit = (form: HTMLFormElement) =>
  form.dispatchEvent(new Event('submit', { cancelable: true }));
const typeInto = (area: HTMLTextAreaElement, value: string) => {
  area.value = value;
  area.dispatchEvent(new Event('input'));
};

describe('RequestDecision (the openers)', () => {
  it('emits the key of an opener, says it opens a dialog, and names the request', async () => {
    const { el, host } = await setup();
    const approve = opener(el, 'approve');
    expect(approve.getAttribute('aria-haspopup')).toBe('dialog');
    expect(approve.getAttribute('aria-describedby')).toBe('row-name');
    expect(approve.id).toBe('row-1-approve');
    approve.click();
    expect(host.opened).toEqual(['approve']);
    // The openers render no form of their own: the section's dialog holds it.
    expect(el.querySelector('aec-request-decision form')).toBeNull();
    el.remove();
  });

  it('blocks a disabled opener and emits nothing from it', async () => {
    const { el, host } = await setup();
    expect(opener(el, 'blocked').disabled).toBe(true);
    opener(el, 'blocked').click();
    expect(host.opened).toEqual([]);
    el.remove();
  });
});

describe('RequestDecisionPanel (the dialog body)', () => {
  it('emits an accept with an empty reason, and reads the busy label while busy', async () => {
    const { fixture, el, host } = await setup();
    const form = await showPanel(fixture, 'approve');
    expect(form.getAttribute('method')).toBe('dialog');
    // A plain accept has no field at all.
    expect(form.querySelector('textarea')).toBeNull();
    submit(form);
    expect(host.choices).toEqual([{ key: 'approve', reason: '' }]);
    host.busy.set(true);
    await render(fixture);
    const confirm = el.querySelector<HTMLButtonElement>(
      '[data-testid="request-decision-confirm"]',
    )!;
    expect(confirm.textContent?.trim()).toBe('Approving…');
    expect(form.getAttribute('aria-busy')).toBe('true');
    // Busy: a second submit and Cancel do nothing.
    submit(form);
    expect(host.choices).toHaveLength(1);
    const cancel = [...form.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Cancel',
    )!;
    expect(cancel.disabled).toBe(true);
    expect(host.cancels).toBe(0);
    el.remove();
  });

  it('Cancel asks the section to close the dialog', async () => {
    const { fixture, el, host } = await setup();
    const form = await showPanel(fixture, 'decline');
    [...form.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel')!.click();
    expect(host.cancels).toBe(1);
    expect(host.choices).toEqual([]);
    el.remove();
  });

  it('offers an optional note on an accept that asks for one (AECI-1948)', async () => {
    const { fixture, el, host } = await setup();
    const form = await showPanel(fixture, 'noted');
    const note = form.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(el.querySelector(`label[for="${note.id}"]`)?.textContent?.trim()).toBe(
      'Note to the sender (optional)',
    );
    expect(note.hasAttribute('aria-required')).toBe(false);
    expect(note.getAttribute('aria-describedby')).toBe('row-1-reason-hint');
    expect(el.querySelector('#row-1-reason-hint')?.textContent).toBe('Emailed to the sender.');
    // Empty is allowed: no refusal, and the note is ''.
    submit(form);
    expect(host.choices).toEqual([{ key: 'noted', reason: '' }]);
    typeInto(note, '  Fixed.  ');
    submit(form);
    expect(host.choices[1]).toEqual({ key: 'noted', reason: 'Fixed.' });
    el.remove();
  });

  it('refuses an empty required note and focuses it (AECI-2452)', async () => {
    const { fixture, el, host } = await setup();
    const form = await showPanel(fixture, 'required');
    const note = form.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(note.getAttribute('aria-required')).toBe('true');
    submit(form);
    await render(fixture);
    expect(host.choices).toEqual([]);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Enter a reason');
    expect(note.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(note);
    typeInto(note, 'Moved on request.');
    submit(form);
    expect(host.choices).toEqual([{ key: 'required', reason: 'Moved on request.' }]);
    el.remove();
  });

  it('declines only with a reason: an empty one sends nothing and focuses the field', async () => {
    const { fixture, el, host } = await setup();
    const form = await showPanel(fixture, 'decline');
    const reason = form.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(reason.getAttribute('aria-required')).toBe('true');
    expect(reason.getAttribute('maxlength')).toBe('500');
    typeInto(reason, '   ');
    submit(form);
    await render(fixture);
    expect(host.choices).toEqual([]);
    const alert = el.querySelector('[role="alert"]')!;
    expect(alert.id).toBe('row-1-error');
    expect(alert.textContent).toContain('Enter a reason. A decline always needs one.');
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(reason);
    // Typing clears the refusal.
    typeInto(reason, '  Not ours.  ');
    await render(fixture);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    submit(form);
    expect(host.choices).toEqual([{ key: 'decline', reason: 'Not ours.' }]);
    el.remove();
  });

  it('leaves Escape to an open list inside the panel, and lets any other Escape through', async () => {
    const { fixture, el } = await setup();
    const form = await showPanel(fixture, 'approve');
    const seen: KeyboardEvent[] = [];
    const listener = (e: Event) => seen.push(e as KeyboardEvent);
    document.addEventListener('keydown', listener);
    el.querySelector('[data-testid="picker"]')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    // Stopped at the panel: the dialog's document listener never sees it.
    expect(seen).toHaveLength(0);
    form
      .querySelector('button')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(seen).toHaveLength(1);
    document.removeEventListener('keydown', listener);
    el.remove();
  });

  it("shows the section's refusal and adds it to the reason's description", async () => {
    const { fixture, el, host } = await setup();
    await showPanel(fixture, 'decline');
    host.error.set('Something went wrong. Please try again.');
    await render(fixture);
    expect(el.querySelector('[role="alert"]')?.id).toBe('row-1-error');
    expect(el.querySelector('textarea')!.getAttribute('aria-describedby')).toBe(
      'row-1-reason-hint row-1-error',
    );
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
