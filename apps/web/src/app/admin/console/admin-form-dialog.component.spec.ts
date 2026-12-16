/**
 * AECI-2483 — the console's shared form dialog (`DESIGN.md` "The Detached-Form Rule").
 *
 * What these pin:
 *   1. It opens on its title, with the host's body (declared in the host, so the host's
 *      `viewChild` still finds what the body holds).
 *   2. It cannot be dismissed while busy: Escape is stopped, the Close icon is disabled
 *      and `close()` does nothing.
 *   3. `finish()` closes it, and `(closed)` carries the message only after it has closed.
 *   4. Focus returns to the opener, and `refocusWhenDropped` falls back when it is gone.
 */
import {
  Component,
  ElementRef,
  provideZonelessChangeDetection,
  signal,
  viewChild,
} from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from './admin-form-dialog';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

@Component({
  imports: [AdminFormDialog, AdminDialogBody],
  template: `
    <button id="opener" type="button" (click)="dlg.open()">Open</button>
    <button id="fallback" type="button">Fallback</button>
    <aec-admin-form-dialog
      #dlg
      dialogTitle="Lift this correction?"
      subtitle="Acme"
      description="The vendor can edit the field again."
      [busy]="busy()"
      (closed)="onClosed($event)"
    >
      <ng-template aecAdminDialogBody>
        <textarea #field aria-label="Reason"></textarea>
        <button type="button" (click)="dlg.close()">Cancel</button>
      </ng-template>
    </aec-admin-form-dialog>
  `,
})
class Host {
  readonly busy = signal(false);
  readonly results: AdminFormDialogResult[] = [];
  readonly dlg = viewChild.required(AdminFormDialog);
  readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  private readonly refocus = injectRefocus();
  removeOpener = false;

  onClosed(result: AdminFormDialogResult): void {
    this.results.push(result);
    if (this.removeOpener) document.getElementById('opener')?.remove();
    this.refocus(['opener', 'fallback']);
  }
}

beforeEach(() => {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
});
afterEach(() => {
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
});

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await flush();
  }
}

async function create() {
  const fixture = TestBed.createComponent(Host);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const opener = document.getElementById('opener') as HTMLButtonElement;
  opener.focus();
  opener.click();
  await settle(fixture);
  return { fixture, host: fixture.componentInstance };
}

const panel = () => document.querySelector<HTMLElement>('[data-testid="admin-form-dialog"]');
const escape = (target: EventTarget) => {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

describe('AdminFormDialog (AECI-2483)', () => {
  it('opens on its title with the description and the host body', async () => {
    const { host } = await create();
    const d = panel()!;
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Lift this correction?');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Acme');
    expect(d.textContent).toContain('The vendor can edit the field again.');
    expect(host.field()?.nativeElement).toBe(d.querySelector('textarea'));
  });

  it('Cancel closes it with no message and focus returns to the opener', async () => {
    const { fixture, host } = await create();
    [...panel()!.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click();
    await closeDelay();
    await settle(fixture);
    expect(panel()).toBeNull();
    expect(host.results).toEqual([{ message: null, reload: false }]);
    expect(document.activeElement?.id).toBe('opener');
  });

  it('cannot be dismissed while busy', async () => {
    const { fixture, host } = await create();
    host.busy.set(true);
    await settle(fixture);
    const d = panel()!;
    expect(escape(d.querySelector('textarea')!).defaultPrevented).toBe(true);
    expect(d.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    expect(d.getAttribute('aria-busy')).toBe('true');
    host.dlg().close();
    await closeDelay();
    await settle(fixture);
    expect(panel()).not.toBeNull();
  });

  it('finish() speaks in the dialog, closes, then hands the message over', async () => {
    const { fixture, host } = await create();
    host.dlg().finish('Correction lifted.', { reload: true });
    await settle(fixture);
    expect(host.results).toHaveLength(0);
    await closeDelay();
    await settle(fixture);
    expect(panel()).toBeNull();
    expect(host.results).toEqual([{ message: 'Correction lifted.', reload: true }]);
  });

  it('falls back to the next id when the opener is gone', async () => {
    const { fixture, host } = await create();
    host.removeOpener = true;
    host.dlg().finish('Done.');
    await closeDelay();
    await settle(fixture);
    expect(document.activeElement?.id).toBe('fallback');
  });
});
