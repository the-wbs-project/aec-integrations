/**
 * AECI-2218, rebuilt by AECI-2508 and AECI-2565: "Add to my stack" in the product hero,
 * its two menus and its status row (`MY_STACK_SPEC.md` §4.5, §6).
 *
 * Pins:
 *  - the first render is one neutral sign-in link, the same for every visitor, so the
 *    cached product page is the same for everyone (§4.5);
 *  - signed out, a press records the save intent for this product only;
 *  - signed in, a press on "Add to my stack" saves in no group. "In my stack" is a menu
 *    button and a press never removes. Its menu moves, removes and links to the list;
 *  - with groups, an arrow opens "Add to <group>" by press or key, and a resting mouse
 *    opens the same list after a delay, never on focus, closing after a grace;
 *  - the menu keys: Up, Down, Home, End, Escape back to the trigger, Tab closes;
 *  - the save intent is carried out once on return, in no group, for the same product
 *    only, and the status line is a polite live region.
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
const GROUP_2: StackGroup = { id: 'group-2', label: 'Preconstruction', position: 1 };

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
/** The visible line: the sentence and the controls beside it. */
const rowText = (el: HTMLElement) =>
  [...(q(el, 'stack-save-status')?.parentElement?.children ?? [])]
    .map((child) => (child.textContent ?? '').replace(/\s+/g, ' ').trim())
    .join(' ');

/** The open menu, rendered in the CDK overlay at the end of the document. */
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const menuItems = () =>
  [...(menu()?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])].map((i) =>
    (i.textContent ?? '').replace(/\s+/g, ' ').trim(),
  );
const menuItem = (name: string) =>
  [...(menu()?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])].find(
    (i) => (i.textContent ?? '').replace(/\s+/g, ' ').trim() === name,
  ) ?? null;

function key(target: Element, name: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: name,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

/** jsdom has no `PointerEvent`: a mouse event with the pointer's type. */
function pointer(target: Element, type: 'pointerenter' | 'pointerleave', pointerType = 'mouse') {
  const event = new MouseEvent(type, { bubbles: false });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  target.dispatchEvent(event);
}

/** A device with a mouse, or a touch screen. */
function stubHover(fine: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({ matches: fine && query.includes('hover: hover'), media: query })),
  );
}

describe('StackSaveButton and StackSaveStatus (AECI-2508, AECI-2565)', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

  it('signed in, no groups: one button, no arrow, and the 44px status row before any press', async () => {
    const { fixture, el } = setup({});
    await hydrate(fixture);

    const button = q(el, 'stack-save-button')!;
    expect(button.textContent?.trim()).toBe('Add to my stack');
    expect(button.hasAttribute('aria-pressed')).toBe(false);
    expect(button.hasAttribute('aria-haspopup')).toBe(false);
    expect(q(el, 'stack-save-choose-group')).toBeNull();
    const row = q(el, 'stack-save-status-row')!;
    expect(row.className).toContain('min-h-11');
    expect(q(el, 'stack-save-status')?.getAttribute('role')).toBe('status');
    expect(q(el, 'stack-save-status')?.getAttribute('aria-live')).toBe('polite');
  });

  it('saves on press: "In my stack" becomes a menu button, and "Saved to your stack. View my stack"', async () => {
    const { fixture, el, api } = setup({});
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
    const button = q(el, 'stack-save-button')!;
    expect(button.textContent?.trim()).toBe('In my stack');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(rowText(el)).toBe('Saved to your stack. View my stack');
    expect(q(el, 'stack-save-view')?.getAttribute('href')).toBe('/account/stack');
    // AECI-2476: the live region holds the sentence only. The link sits beside it.
    expect(statusText(el)).toBe('Saved to your stack.');
    expect(q(el, 'stack-save-view')?.closest('[role="status"]')).toBeNull();
    // AECI-2565: the status row holds no group control.
    expect(q(el, 'stack-save-status-row')?.querySelector('[role="combobox"]')).toBeNull();
  });

  it('"In my stack" opens a menu and never removes on a press', async () => {
    const { fixture, el, api } = setup({
      getStack: async () => stack([{ productId: PRODUCT_ID, id: 'a' }]),
    });
    await hydrate(fixture);
    const button = q(el, 'stack-save-button')!;
    button.focus();
    button.click();
    await hydrate(fixture);

    expect(api.removeStackItem).not.toHaveBeenCalled();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe(menu()?.id);
    expect(menu()?.getAttribute('aria-labelledby')).toBe(button.id);
    // No groups: Remove and View only, no "Group" set.
    expect(menuItems()).toEqual(['Remove from my stack', 'View my stack']);
    expect(menu()?.querySelector('[role="menuitemradio"]')).toBeNull();
    // AECI-2681: not on "Remove", so a second Enter changes nothing.
    expect(document.activeElement).toBe(menuItem('View my stack'));
    // AECI-2550: the overlay is outside the host, so the menu carries the class itself.
    expect(menu()?.closest('.ph-no-capture')).not.toBeNull();
    expect(menuItem('View my stack')?.getAttribute('href')).toBe('/account/stack');

    // A second press closes it.
    button.click();
    await hydrate(fixture);
    expect(menu()).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('with groups, the menu ticks the current group, and choosing another moves it', async () => {
    const { fixture, el, api } = setup({
      getStack: async () => stack([{ productId: PRODUCT_ID, id: 'a' }], [GROUP, GROUP_2]),
      moveStackItem: async (_id, g) =>
        stack([{ productId: PRODUCT_ID, groupId: g, id: 'a' }], [GROUP, GROUP_2]),
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    expect(menu()?.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe('Group');
    expect(menuItems()).toEqual([
      'Field tools',
      'Preconstruction',
      'Ungrouped',
      'Remove from my stack',
      'View my stack',
    ]);
    const radios = [...menu()!.querySelectorAll('[role="menuitemradio"]')];
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect(menu()?.querySelector('[role="separator"]')).not.toBeNull();

    menuItem('Preconstruction')!.click();
    await hydrate(fixture);
    expect(api.moveStackItem).toHaveBeenCalledWith('a', GROUP_2.id);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(q(el, 'stack-save-button'));
    expect(statusText(el)).toBe('Moved to Preconstruction.');

    // Back to no group: "Moved to Ungrouped."
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    expect(
      [...menu()!.querySelectorAll('[role="menuitemradio"]')].map((r) =>
        r.getAttribute('aria-checked'),
      ),
    ).toEqual(['false', 'true', 'false']);
    menuItem('Ungrouped')!.click();
    await hydrate(fixture);
    expect(api.moveStackItem).toHaveBeenLastCalledWith('a', null);
    expect(statusText(el)).toBe('Moved to Ungrouped.');
  });

  it('a product in a group and in no group ticks neither, says so, and choosing one leaves it there only', async () => {
    const { fixture, el, api } = setup({
      getStack: async () =>
        stack(
          [
            { productId: PRODUCT_ID, groupId: GROUP.id, id: 'a' },
            { productId: PRODUCT_ID, groupId: null, id: 'b' },
          ],
          [GROUP, GROUP_2],
        ),
      removeStackItem: async () =>
        stack([{ productId: PRODUCT_ID, groupId: GROUP.id, id: 'a' }], [GROUP, GROUP_2]),
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);

    expect(menu()?.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(
      'In 1 group and Ungrouped',
    );
    // Nothing is ticked, so focus is on the item that changes nothing (AECI-2681).
    expect(document.activeElement).toBe(menuItem('View my stack'));
    expect(menu()?.querySelector('[aria-checked="true"]')).toBeNull();

    menuItem('Field tools')!.click();
    await hydrate(fixture);
    // It already sits in Field tools: nothing moves, the other placement goes.
    expect(api.moveStackItem).not.toHaveBeenCalled();
    expect(api.removeStackItem).toHaveBeenCalledWith('b');
    expect(api.removeStackItem).not.toHaveBeenCalledWith('a');
    expect(statusText(el)).toBe('Moved to Field tools.');
  });

  // AECI-2681, D12: "Ungrouped" is not a group, so it is never counted as one.
  it.each([
    [[GROUP.id, GROUP_2.id], 'In 2 groups'],
    [[GROUP.id, GROUP_2.id, null], 'In 2 groups and Ungrouped'],
    [[GROUP.id, null], 'In 1 group and Ungrouped'],
    [[GROUP.id], 'Group'],
    [[null], 'Group'],
  ])('names the places %j "%s"', async (places, heading) => {
    const { fixture, el } = setup({
      getStack: async () =>
        stack(
          places.map((groupId, n) => ({ productId: PRODUCT_ID, groupId, id: `i${n}` })),
          [GROUP, GROUP_2],
        ),
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    expect(menu()?.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(heading);
  });

  // AECI-2681, D9: a second Enter moved the product to the first group, with no Undo.
  it('opens on the ticked group, and choosing it again changes nothing', async () => {
    const { fixture, el, api } = setup({
      getStack: async () =>
        stack([{ productId: PRODUCT_ID, groupId: GROUP_2.id, id: 'a' }], [GROUP, GROUP_2]),
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    expect(document.activeElement).toBe(menuItem('Preconstruction'));
    (document.activeElement as HTMLElement).click();
    await hydrate(fixture);
    expect(menu()).toBeNull();
    expect(api.moveStackItem).not.toHaveBeenCalled();
    expect(api.removeStackItem).not.toHaveBeenCalled();
  });

  it('menu keys: Down and Up wrap, Home and End jump, Escape returns focus, Tab closes', async () => {
    const { fixture, el } = setup({
      getStack: async () => stack([{ productId: PRODUCT_ID, id: 'a' }], [GROUP]),
    });
    await hydrate(fixture);
    const button = q(el, 'stack-save-button')!;
    button.focus();

    // The down arrow on the closed button opens it on the ticked place (AECI-2681).
    key(button, 'ArrowDown');
    await hydrate(fixture);
    expect(document.activeElement).toBe(menuItem('Ungrouped'));
    key(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(menuItem('Field tools'));
    const at = () => (document.activeElement?.textContent ?? '').replace(/\s+/g, ' ').trim();

    key(document.activeElement!, 'ArrowDown');
    expect(at()).toBe('Ungrouped');
    key(document.activeElement!, 'End');
    expect(at()).toBe('View my stack');
    key(document.activeElement!, 'ArrowDown');
    expect(at()).toBe('Field tools');
    key(document.activeElement!, 'ArrowUp');
    expect(at()).toBe('View my stack');
    key(document.activeElement!, 'Home');
    expect(at()).toBe('Field tools');

    // Escape: closed, focus back on the trigger.
    const esc = key(document.activeElement!, 'Escape');
    await hydrate(fixture);
    expect(esc.defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button);

    // The up arrow opens it on the last item.
    key(button, 'ArrowUp');
    await hydrate(fixture);
    expect(at()).toBe('View my stack');

    // Tab: closed, and focus is on the trigger, so the Tab moves on from there.
    const tab = key(document.activeElement!, 'Tab');
    await hydrate(fixture);
    expect(tab.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('a key pressed before the menu draws wins over the open that came before it', async () => {
    const { fixture, el } = setup({
      getStack: async () => stack([{ productId: PRODUCT_ID, id: 'a' }]),
    });
    await hydrate(fixture);
    const button = q(el, 'stack-save-button')!;
    button.focus();
    // Enter opens the menu, and the up arrow lands before the menu has drawn.
    button.click();
    key(button, 'ArrowUp');
    await hydrate(fixture);
    expect(document.activeElement).toBe(menuItem('View my stack'));
  });

  it('"Remove from my stack" removes from every group, and Undo puts each back', async () => {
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
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    menuItem('Remove from my stack')!.click();
    await hydrate(fixture);

    expect(api.removeStackItem).toHaveBeenCalledWith('a');
    expect(api.removeStackItem).toHaveBeenCalledWith('b');
    expect(menu()).toBeNull();
    const button = q(el, 'stack-save-button')!;
    expect(button.textContent?.trim()).toBe('Add to my stack');
    // Focus stays on the main button, which is the same element in both states.
    expect(document.activeElement).toBe(button);
    expect(rowText(el)).toBe('Removed from your stack. Undo');
    expect(statusText(el)).toBe('Removed from your stack.');
    expect(q(el, 'stack-save-undo')?.closest('[role="status"]')).toBeNull();

    q(el, 'stack-save-undo')!.focus();
    q(el, 'stack-save-undo')!.click();
    // AECI-2476: Undo goes away as it acts, so focus is on the main button at once.
    expect(document.activeElement).toBe(q(el, 'stack-save-button'));
    await hydrate(fixture);
    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, GROUP.id);
    expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
    expect(rowText(el)).toBe('Back in your stack. View my stack');
    expect(q(el, 'stack-save-undo')).toBeNull();
    expect(document.activeElement).toBe(q(el, 'stack-save-button'));
  });

  describe('"Add to my stack" with groups', () => {
    function withGroups() {
      return setup({
        getStack: async () => stack([], [GROUP, GROUP_2]),
        addStackItem: async (_p, g) =>
          stack([{ productId: PRODUCT_ID, groupId: g, id: 'new' }], [GROUP, GROUP_2]),
      });
    }

    it('a press on the button still saves at once, in no group', async () => {
      const { fixture, el, api } = withGroups();
      await hydrate(fixture);
      q(el, 'stack-save-button')!.click();
      await hydrate(fixture);

      expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
      expect(statusText(el)).toBe('Saved to your stack.');
      // Saved: the arrow goes, and the menu carries the group choice.
      expect(q(el, 'stack-save-choose-group')).toBeNull();
    });

    it('the arrow opens "Add to <group>" and "Ungrouped", and a choice saves into it', async () => {
      const { fixture, el, api } = withGroups();
      await hydrate(fixture);
      const arrow = q(el, 'stack-save-choose-group')!;
      expect(arrow.getAttribute('aria-label')).toBe('Choose a group');
      expect(arrow.getAttribute('aria-haspopup')).toBe('menu');
      expect(arrow.getAttribute('aria-expanded')).toBe('false');

      arrow.click();
      await hydrate(fixture);
      expect(arrow.getAttribute('aria-expanded')).toBe('true');
      expect(menu()?.getAttribute('aria-labelledby')).toBe(arrow.id);
      expect(menuItems()).toEqual(['Add to Field tools', 'Add to Preconstruction', 'Ungrouped']);
      expect(document.activeElement).toBe(menuItem('Add to Field tools'));
      expect(menu()?.closest('.ph-no-capture')).not.toBeNull();

      menuItem('Add to Preconstruction')!.click();
      await hydrate(fixture);
      expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, GROUP_2.id);
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(q(el, 'stack-save-button'));
      expect(q(el, 'stack-save-button')?.textContent?.trim()).toBe('In my stack');
      expect(rowText(el)).toBe('Saved to Preconstruction. View my stack');
    });

    it('"Ungrouped" in the list saves in no group', async () => {
      const { fixture, el, api } = withGroups();
      await hydrate(fixture);
      q(el, 'stack-save-choose-group')!.click();
      await hydrate(fixture);
      menuItem('Ungrouped')!.click();
      await hydrate(fixture);
      expect(api.addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
      expect(statusText(el)).toBe('Saved to your stack.');
    });

    it('the arrow opens by the down arrow on its first item and by the up arrow on its last', async () => {
      const { fixture, el } = withGroups();
      await hydrate(fixture);
      const arrow = q(el, 'stack-save-choose-group')!;
      arrow.focus();
      key(arrow, 'ArrowDown');
      await hydrate(fixture);
      expect(document.activeElement).toBe(menuItem('Add to Field tools'));

      key(document.activeElement!, 'Escape');
      await hydrate(fixture);
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(arrow);

      key(arrow, 'ArrowUp');
      await hydrate(fixture);
      expect(document.activeElement).toBe(menuItem('Ungrouped'));
    });

    it('focus alone opens nothing', async () => {
      stubHover(true);
      const { fixture, el } = withGroups();
      await hydrate(fixture);
      q(el, 'stack-save-button')!.focus();
      q(el, 'stack-save-choose-group')!.focus();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await hydrate(fixture);
      expect(menu()).toBeNull();
    });

    it('a resting mouse opens the list after the delay, without moving focus, and it stays while hovered', async () => {
      stubHover(true);
      const { fixture, el } = withGroups();
      await hydrate(fixture);
      const control = q(el, 'stack-save-control')!;
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      outside.focus();

      vi.useFakeTimers();
      pointer(control, 'pointerenter');
      vi.advanceTimersByTime(199);
      fixture.detectChanges();
      expect(menu()).toBeNull();
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(menu()).not.toBeNull();
      expect(q(el, 'stack-save-choose-group')?.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(outside);

      // The pointer crosses to the list within the grace: it stays.
      pointer(control, 'pointerleave');
      vi.advanceTimersByTime(200);
      pointer(menu()!.parentElement!, 'pointerenter');
      vi.advanceTimersByTime(1_000);
      fixture.detectChanges();
      expect(menu()).not.toBeNull();

      // It leaves the list: closed after the grace.
      pointer(menu()!.parentElement!, 'pointerleave');
      vi.advanceTimersByTime(259);
      fixture.detectChanges();
      expect(menu()).not.toBeNull();
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(menu()).toBeNull();
    });

    it('a pointer that passes over opens nothing', async () => {
      stubHover(true);
      const { fixture, el } = withGroups();
      await hydrate(fixture);
      const control = q(el, 'stack-save-control')!;
      vi.useFakeTimers();
      pointer(control, 'pointerenter');
      vi.advanceTimersByTime(120);
      pointer(control, 'pointerleave');
      vi.advanceTimersByTime(1_000);
      fixture.detectChanges();
      expect(menu()).toBeNull();
    });

    it('Escape closes a hover-opened list and leaves focus where it was', async () => {
      stubHover(true);
      const { fixture, el } = withGroups();
      await hydrate(fixture);
      const button = q(el, 'stack-save-button')!;
      button.focus();
      vi.useFakeTimers();
      pointer(q(el, 'stack-save-control')!, 'pointerenter');
      vi.advanceTimersByTime(200);
      fixture.detectChanges();
      expect(menu()).not.toBeNull();

      key(document.body, 'Escape');
      fixture.detectChanges();
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(button);
    });

    it('a press on the arrow while hover holds the list open moves focus into it', async () => {
      stubHover(true);
      const { fixture, el } = withGroups();
      await hydrate(fixture);
      vi.useFakeTimers();
      pointer(q(el, 'stack-save-control')!, 'pointerenter');
      vi.advanceTimersByTime(200);
      fixture.detectChanges();
      q(el, 'stack-save-choose-group')!.click();
      fixture.detectChanges();
      expect(menu()).not.toBeNull();
      expect(document.activeElement).toBe(menuItem('Add to Field tools'));
      // Press-opened now: the pointer leaving does not close it.
      pointer(q(el, 'stack-save-control')!, 'pointerleave');
      vi.advanceTimersByTime(1_000);
      fixture.detectChanges();
      expect(menu()).not.toBeNull();
    });

    it('a touch or a device without hover never opens the list by pointer', async () => {
      stubHover(false);
      const { fixture, el } = withGroups();
      await hydrate(fixture);
      vi.useFakeTimers();
      pointer(q(el, 'stack-save-control')!, 'pointerenter', 'mouse');
      pointer(q(el, 'stack-save-control')!, 'pointerenter', 'touch');
      vi.advanceTimersByTime(1_000);
      fixture.detectChanges();
      expect(menu()).toBeNull();
    });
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
    expect(q(el, 'stack-save-button')?.textContent?.trim()).toBe('Add to my stack');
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
    menuItem('Remove from my stack')!.click();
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

  // AECI-2551 (defect 6): a failed move says so, and the menu still offers the move.
  it('says so when a move fails, and the menu can try again', async () => {
    const { fixture, el } = setup({
      getStack: async () => stack([{ productId: PRODUCT_ID, id: 'a' }], [GROUP]),
      moveStackItem: async () => {
        throw httpError(500, 'INTERNAL');
      },
    });
    await hydrate(fixture);
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    menuItem('Field tools')!.click();
    await hydrate(fixture);

    expect(statusText(el)).toBe('Could not save that change. Try again.');
    q(el, 'stack-save-button')!.click();
    await hydrate(fixture);
    expect(menuItem('Field tools')?.getAttribute('aria-checked')).toBe('false');
    expect(menuItem('Ungrouped')?.getAttribute('aria-checked')).toBe('true');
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
    menuItem('Remove from my stack')!.click();
    await hydrate(fixture);

    expect(api.getStack).toHaveBeenCalledTimes(2);
    expect(rowText(el)).toBe('Removed from your stack. Undo');
    expect(q(el, 'stack-save-button')?.textContent?.trim()).toBe('Add to my stack');
  });

  it('on return from sign-in, saves the product the intent names, once, in no group', async () => {
    recordStackSaveIntent(PRODUCT_ID);
    const { fixture, el, api } = setup({
      getStack: async () => stack([], [GROUP]),
      addStackItem: async () => stack([{ productId: PRODUCT_ID }], [GROUP]),
    });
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
