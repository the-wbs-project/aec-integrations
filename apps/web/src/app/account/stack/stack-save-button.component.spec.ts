/**
 * AECI-2218, rebuilt by AECI-2508: "Add to my stack" in the product hero and its status
 * row (`MY_STACK_SPEC.md` §4.5, §6, mock-ups 1a, 1c to 1e).
 *
 * Pins:
 *  - the first render is one neutral sign-in link, the same for every visitor, so the
 *    cached product page is the same for everyone (§4.5);
 *  - signed out, a press records the save intent for this product only;
 *  - signed in, the toggle (`aria-pressed`) saves, removes from every group, and undoes;
 *  - the save intent is carried out once on return, for the same product only;
 *  - "Add to a group" moves the saved item, and the status line is a polite live region.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyStackResponse, StackGroup } from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AuthService } from '../../auth/auth.service';
import { SessionStatus } from '../../auth/session-status';
import { SignInDialogService } from '../../auth/sign-in-dialog/sign-in-dialog.service';
import { AccountApi } from '../account-api';
import { MY_STACK_ON } from './my-stack-flag';
import { StackSaveButton } from './stack-save-button';
import { STACK_SAVE_INTENT_KEY, recordStackSaveIntent } from './stack-save-intent';
import { StackSaveState } from './stack-save-state';
import { StackSaveStatus } from './stack-save-status';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ID = '00000000-0000-4000-8000-000000000002';
const GROUP: StackGroup = { id: 'group-1', label: 'Field tools', position: 0 };

function stack(
  items: { productId: string; groupId?: string | null; id?: string }[] = [],
  groups: StackGroup[] = [],
): MyStackResponse {
  return {
    items: items.map((it, n) => ({
      id: it.id ?? `item-${n}`,
      group_id: it.groupId ?? null,
      added_at: '2026-12-01T00:00:00.000Z',
      product: { id: it.productId, name: `P${n}`, slug: `p${n}`, logo_url: null, listed: true },
    })),
    groups,
    settings: { excluded_from_totals: false, notice_seen_at: '2026-12-01T00:00:00.000Z' },
    limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
  };
}

@Component({
  selector: 'aec-test-hero',
  imports: [StackSaveButton, StackSaveStatus],
  providers: [StackSaveState],
  template: `
    <aec-stack-save-button [productId]="productId" slug="revit" productName="Revit" />
    <aec-stack-save-status />
  `,
})
class TestHero {
  productId = PRODUCT_ID;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function setup(opts: {
  signedIn?: boolean;
  getStack?: () => Promise<MyStackResponse>;
  addStackItem?: (productId: string, groupId: string | null) => Promise<MyStackResponse>;
  removeStackItem?: (itemId: string) => Promise<MyStackResponse>;
  moveStackItem?: (itemId: string, groupId: string | null) => Promise<MyStackResponse>;
}) {
  const api = {
    getStack: vi.fn(opts.getStack ?? (async () => stack())),
    addStackItem: vi.fn(opts.addStackItem ?? (async () => stack([{ productId: PRODUCT_ID }]))),
    removeStackItem: vi.fn(opts.removeStackItem ?? (async () => stack())),
    moveStackItem: vi.fn(opts.moveStackItem ?? (async () => stack())),
  };
  const sessionStatus = { markSignedOut: vi.fn() };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      // AECI-2474: the tier switch on, as on local dev and staging.
      { provide: MY_STACK_ON, useValue: true },
      // The sign-in link navigates on a press.
      provideRouter([{ path: 'auth/login', children: [] }]),
      {
        provide: AuthService,
        useValue: {
          isConfigured: () => true,
          isSignedIn: vi.fn(async () => opts.signedIn ?? true),
          // The AECI-954 probe after a 401: no session survives.
          sessionSnapshot: vi.fn(async () => ({ signedIn: false })),
        },
      },
      { provide: SessionStatus, useValue: sessionStatus },
      { provide: AccountApi, useValue: api },
      { provide: Analytics, useValue: { stackItemAdded: vi.fn(), stackEdited: vi.fn() } },
    ],
  });
  const fixture = TestBed.createComponent(TestHero);
  // In the document, so focus can be read.
  document.body.appendChild(fixture.nativeElement as HTMLElement);
  return { fixture, api, sessionStatus, el: fixture.nativeElement as HTMLElement };
}

function httpError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

async function hydrate(fixture: ReturnType<typeof setup>['fixture']): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();
  }
  fixture.detectChanges();
}

const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
/** The announced region's text: the sentence only (AECI-2476). */
const statusText = (el: HTMLElement) =>
  (q(el, 'stack-save-status')?.textContent ?? '').replace(/\s+/g, ' ').trim();
/** The visible line: the sentence and the controls beside it, but not the select. */
const rowText = (el: HTMLElement) =>
  [...(q(el, 'stack-save-status')?.parentElement?.children ?? [])]
    .map((child) => (child.textContent ?? '').replace(/\s+/g, ' ').trim())
    .join(' ');

describe('StackSaveButton and StackSaveStatus (AECI-2508)', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    localStorage.clear();
  });
  afterEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
  });

  it('first renders one neutral sign-in link, and reads nothing', () => {
    const { fixture, el, api } = setup({});
    fixture.detectChanges();

    const link = q(el, 'stack-save-sign-in') as HTMLAnchorElement;
    expect(link.textContent?.trim()).toBe('Add to my stack');
    expect(link.getAttribute('href')).toBe('/auth/login?return=%2Fproducts%2Frevit');
    expect(link.getAttribute('rel')).toBe('nofollow');
    expect(q(el, 'stack-save-status-row')).toBeNull();
    expect(api.getStack).not.toHaveBeenCalled();
  });

  it('signed out: keeps the link, reads no list, and a press records this product', async () => {
    const { fixture, el, api } = setup({ signedIn: false });
    await hydrate(fixture);

    const link = q(el, 'stack-save-sign-in')!;
    expect(api.getStack).not.toHaveBeenCalled();
    expect(q(el, 'stack-save-status-row')).toBeNull();
    link.click();

    const stored = JSON.parse(localStorage.getItem(STACK_SAVE_INTENT_KEY) ?? 'null') as {
      productId: string;
    } | null;
    expect(stored?.productId).toBe(PRODUCT_ID);
  });

  // AECI-2477: the press opens the sign-in dialog over the product page.
  it('signed out: a press opens the sign-in dialog back to this product', async () => {
    const { fixture, el } = setup({ signedIn: false });
    const dialog = TestBed.inject(SignInDialogService);
    dialog.attachHost();
    await hydrate(fixture);

    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    q(el, 'stack-save-sign-in')!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(dialog.opening()).toMatchObject({
      prompt: 'stack',
      returnPath: '/products/revit',
      product: 'Revit',
    });
    expect(localStorage.getItem(STACK_SAVE_INTENT_KEY)).not.toBeNull();
  });

  it('signed out: cancelling the dialog forgets the press, a started sign-in keeps it', async () => {
    const { fixture, el } = setup({ signedIn: false });
    const dialog = TestBed.inject(SignInDialogService);
    dialog.attachHost();
    await hydrate(fixture);
    const press = () =>
      q(el, 'stack-save-sign-in')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
      );

    press();
    dialog.close();
    expect(localStorage.getItem(STACK_SAVE_INTENT_KEY)).toBeNull();

    press();
    dialog.markStarted();
    dialog.close();
    expect(localStorage.getItem(STACK_SAVE_INTENT_KEY)).not.toBeNull();
  });

  it('shows nothing when the API answers 404 (the switch is off)', async () => {
    const { fixture, el } = setup({
      getStack: async () => {
        throw new HttpErrorResponse({ status: 404 });
      },
    });
    await hydrate(fixture);

    expect(q(el, 'stack-save-sign-in')).toBeNull();
    expect(q(el, 'stack-save-button')).toBeNull();
  });

  it('signed in: a toggle, with the 44px status row reserved before any press', async () => {
    const { fixture, el } = setup({});
    await hydrate(fixture);

    const button = q(el, 'stack-save-button')!;
    expect(button.textContent?.trim()).toBe('Add to my stack');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    const row = q(el, 'stack-save-status-row')!;
    expect(row.className).toContain('min-h-11');
    expect(q(el, 'stack-save-status')?.getAttribute('role')).toBe('status');
    expect(q(el, 'stack-save-status')?.getAttribute('aria-live')).toBe('polite');
  });

  it('saves on press: "In my stack", pressed, and "Saved to your stack. View my stack"', async () => {
    const { fixture, el, api } = setup({});
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
    const button = q(el, 'stack-save-button')!;
    expect(button.textContent?.trim()).toBe('In my stack');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(rowText(el)).toBe('Saved to your stack. View my stack');
    expect(q(el, 'stack-save-view')?.getAttribute('href')).toBe('/account/stack');
    // AECI-2476: the live region holds the sentence only. The link sits beside it.
    expect(statusText(el)).toBe('Saved to your stack.');
    expect(q(el, 'stack-save-view')?.closest('[role="status"]')).toBeNull();
    // No groups, no picker (mock-up 1e).
    expect(q(el, 'stack-save-group')).toBeNull();
  });

  it('removes from every group on a second press, and Undo puts each back', async () => {
    const { fixture, el, api } = setup({
      getStack: async () =>
        stack(
          [
            { productId: PRODUCT_ID, groupId: GROUP.id, id: 'a' },
            { productId: PRODUCT_ID, groupId: null, id: 'b' },
          ],
          [GROUP],
        ),
      removeStackItem: async () => stack([], [GROUP]),
      addStackItem: async (_p, g) => stack([{ productId: PRODUCT_ID, groupId: g }], [GROUP]),
    });
    await hydrate(fixture);
    expect(q(el, 'stack-save-button')?.getAttribute('aria-pressed')).toBe('true');

    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    expect(api.removeStackItem).toHaveBeenCalledWith('a');
    expect(api.removeStackItem).toHaveBeenCalledWith('b');
    expect(q(el, 'stack-save-button')?.getAttribute('aria-pressed')).toBe('false');
    expect(rowText(el)).toBe('Removed from your stack. Undo');
    expect(statusText(el)).toBe('Removed from your stack.');
    expect(q(el, 'stack-save-undo')?.closest('[role="status"]')).toBeNull();

    q(el, 'stack-save-undo')!.focus();
    q(el, 'stack-save-undo')!.click();
    // AECI-2476: Undo goes away as it acts, so focus is on the toggle at once.
    expect(document.activeElement).toBe(q(el, 'stack-save-button'));
    await hydrate(fixture);
    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, GROUP.id);
    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
    expect(rowText(el)).toBe('Back in your stack. View my stack');
    expect(q(el, 'stack-save-undo')).toBeNull();
    expect(document.activeElement).toBe(q(el, 'stack-save-button'));
  });

  it('offers "Add to a group" once the reader has groups, and moves the saved item', async () => {
    const { fixture, el, api } = setup({
      getStack: async () => stack([], [GROUP]),
      addStackItem: async () => stack([{ productId: PRODUCT_ID, id: 'new' }], [GROUP]),
      moveStackItem: async () =>
        stack([{ productId: PRODUCT_ID, groupId: GROUP.id, id: 'new' }], [GROUP]),
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    const picker = q(el, 'stack-save-group');
    expect(picker).not.toBeNull();
    expect(picker!.querySelector('button')?.textContent?.trim()).toBe('Add to a group');

    // The listbox opens in a CDK overlay, which jsdom does not drive (`aec-select`
    // spec). Its `changed` output calls `moveTo`, so call that directly.
    await fixture.debugElement.injector.get(StackSaveState).moveTo(GROUP.id);
    await hydrate(fixture);

    expect(api.moveStackItem).toHaveBeenCalledWith('new', GROUP.id);
    expect(rowText(el)).toBe('Saved to Field tools. View my stack');
    // AECI-2476: the select is beside the announced sentence, not in it.
    expect(statusText(el)).toBe('Saved to Field tools.');
    expect(q(el, 'stack-save-group')?.closest('[role="status"]')).toBeNull();

    // AECI-2476: back to Ungrouped read "Saved to ." with no group name.
    api.moveStackItem.mockImplementation(async () =>
      stack([{ productId: PRODUCT_ID, groupId: null, id: 'new' }], [GROUP]),
    );
    await fixture.debugElement.injector.get(StackSaveState).moveTo(null);
    await hydrate(fixture);
    expect(api.moveStackItem).toHaveBeenLastCalledWith('new', null);
    expect(statusText(el)).toBe('Saved to your stack.');
  });

  it('says so when the stack is full, and when a save fails', async () => {
    const { fixture, el } = setup({
      addStackItem: async () => {
        throw new HttpErrorResponse({
          status: 422,
          error: { error: { code: 'STACK_LIMIT', message: 'Full', details: { limit: 'items' } } },
        });
      },
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    expect(statusText(el)).toContain('Your stack is full. Remove a product to add another.');
    expect(q(el, 'stack-save-button')?.getAttribute('aria-pressed')).toBe('false');
  });

  // AECI-2551 (defect 2): an expired session. The line says so and offers sign-in back
  // to this product, the header flips to signed out, and the press is kept so the
  // save completes on return, as the signed-out flow does.
  it('a save whose session ended offers sign-in and keeps the press', async () => {
    const { fixture, el, sessionStatus } = setup({
      addStackItem: async () => {
        throw httpError(401, 'UNAUTHENTICATED');
      },
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    expect(q(el, 'stack-session-ended')?.getAttribute('role')).toBe('alert');
    expect(rowText(el)).toContain('Your session has ended. Sign in again');
    expect(rowText(el)).not.toContain('Try again');
    expect(q(el, 'stack-session-sign-in')?.getAttribute('href')).toBe('/auth/login');
    expect(sessionStatus.markSignedOut).toHaveBeenCalled();
    const intent = JSON.parse(localStorage.getItem(STACK_SAVE_INTENT_KEY) ?? 'null') as {
      productId: string;
    } | null;
    expect(intent?.productId).toBe(PRODUCT_ID);
  });

  // AECI-2551 (defect 11): a 429 says to wait a minute.
  it('says to wait a minute when the limiter answers 429', async () => {
    const { fixture, el } = setup({
      addStackItem: async () => {
        throw httpError(429, 'RATE_LIMITED');
      },
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    expect(statusText(el)).toBe('Too many changes in a short time. Wait a minute, then try again.');
    expect(localStorage.getItem(STACK_SAVE_INTENT_KEY)).toBeNull();
  });

  // AECI-2551 (defect 6): a failed Undo keeps Undo, and a second Undo puts it back.
  it('keeps Undo when Undo fails, so the reader can press it again', async () => {
    let failNext = true;
    const { fixture, el, api } = setup({
      getStack: async () => stack([{ productId: PRODUCT_ID, id: 'a' }]),
      removeStackItem: async () => stack(),
      addStackItem: async () => {
        if (failNext) {
          failNext = false;
          throw httpError(500, 'INTERNAL');
        }
        return stack([{ productId: PRODUCT_ID, id: 'back' }]);
      },
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    q(el, 'stack-save-undo')!.click();
    await hydrate(fixture);

    expect(statusText(el)).toBe('Could not save that change. Try again.');
    expect(q(el, 'stack-save-undo')).not.toBeNull();

    q(el, 'stack-save-undo')!.click();
    await hydrate(fixture);
    expect(api.addStackItem).toHaveBeenCalledTimes(2);
    expect(rowText(el)).toBe('Back in your stack. View my stack');
  });

  // AECI-2551 (defect 6): a failed move keeps the group select.
  it('keeps "Add to a group" when a move fails', async () => {
    const { fixture, el } = setup({
      getStack: async () => stack([], [GROUP]),
      addStackItem: async () => stack([{ productId: PRODUCT_ID, id: 'new' }], [GROUP]),
      moveStackItem: async () => {
        throw httpError(500, 'INTERNAL');
      },
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    await fixture.debugElement.injector.get(StackSaveState).moveTo(GROUP.id);
    await hydrate(fixture);

    expect(statusText(el)).toBe('Could not save that change. Try again.');
    expect(q(el, 'stack-save-group')).not.toBeNull();
  });

  // AECI-2551 (defect 7): another tab already removed it. The removal is done, not failed.
  it('treats a removal another tab already made as removed', async () => {
    const { fixture, el, api } = setup({
      getStack: async () => stack([{ productId: PRODUCT_ID, id: 'a' }]),
      removeStackItem: async () => {
        throw httpError(404, 'NOT_FOUND');
      },
    });
    await hydrate(fixture);
    // The other tab's removal: the re-read after the 404 holds nothing.
    api.getStack.mockImplementation(async () => stack());
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    expect(api.getStack).toHaveBeenCalledTimes(2);
    expect(rowText(el)).toBe('Removed from your stack. Undo');
    expect(q(el, 'stack-save-button')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('on return from sign-in, saves the product the intent names, once', async () => {
    recordStackSaveIntent(PRODUCT_ID);
    const { fixture, el, api } = setup({});
    await hydrate(fixture);

    expect(api.addStackItem).toHaveBeenCalledTimes(1);
    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
    expect(rowText(el)).toBe('Saved to your stack. View my stack');
    expect(localStorage.getItem(STACK_SAVE_INTENT_KEY)).toBeNull();
  });

  it('never saves for an intent on another product, and removes that intent', async () => {
    recordStackSaveIntent(OTHER_ID);
    const { fixture, api } = setup({});
    await hydrate(fixture);

    expect(api.addStackItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(STACK_SAVE_INTENT_KEY)).toBeNull();
  });

  it('never saves for an expired intent', async () => {
    recordStackSaveIntent(PRODUCT_ID, Date.now() - 31 * 60 * 1000);
    const { fixture, api } = setup({});
    await hydrate(fixture);

    expect(api.addStackItem).not.toHaveBeenCalled();
  });
});
