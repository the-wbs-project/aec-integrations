/**
 * `/account/stack` (AECI-2218, rebuilt by AECI-2507 to mock-ups 3a to 3i and 4,
 * `docs/MY_STACK_SPEC.md` §6 "The stack page").
 *
 * Pins: groups then "Ungrouped", which hides until a group exists; the vendor line; a
 * product that left the catalog has no link; the switch off (404) shows "not found"; the
 * empty state; each row's menu; remove turns into an undo line and undo saves the product
 * again into its group; a move confirms on the row; the group menu's ends; the duplicate
 * group name, from the page and from the API; an empty group deletes at once with undo,
 * a full one asks first; the payoff and the filter box; analytics get counts only (§4.4).
 */
import {
  HttpErrorResponse,
  HttpHeaders,
  HttpResponse,
  provideHttpClient,
} from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiErrorCode,
  STACK_MAX_GROUPS,
  STACK_MAX_ITEMS,
  type MyStackResponse,
  type StackItem,
} from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AuthService } from '../../auth/auth.service';
import { SessionStatus } from '../../auth/session-status';
import { ProductCombobox } from '../../shared/product-combobox/product-combobox';
import { RowActionsMenu } from '../../shared/row-actions-menu/row-actions-menu';
import { AccountApi } from '../account-api';
import { MyStackPage } from './my-stack-page';
import { MY_STACK_ON } from './my-stack-flag';
import { MyStackStore } from './my-stack-store';
import { StackItemRow } from './stack-item-row';

const PRECON = 'group-1';
const FIELD = 'group-2';

function item(
  id: string,
  name: string,
  groupId: string | null,
  extra: Partial<StackItem['product']> = {},
): StackItem {
  return {
    id,
    group_id: groupId,
    added_at: '2026-12-01T00:00:00.000Z',
    product: {
      id: `p-${id}`,
      name,
      slug: name.toLowerCase().replace(/\s+/g, '-'),
      logo_url: null,
      vendor_name: `${name} Inc`,
      listed: true,
      ...extra,
    },
  };
}

function stack(overrides: Partial<MyStackResponse> = {}): MyStackResponse {
  return {
    items: [
      item('item-1', 'Procore', PRECON),
      item('item-2', 'Gone Tool', null, { slug: null, vendor_name: null, listed: false }),
      item('item-3', 'Revit', PRECON),
    ],
    groups: [
      { id: PRECON, label: 'Preconstruction', position: 0 },
      { id: FIELD, label: 'Field tools', position: 1 },
    ],
    settings: { excluded_from_totals: false, notice_seen_at: '2026-12-01T00:00:00.000Z' },
    limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
    ...overrides,
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function setup(
  api: Partial<Record<keyof AccountApi, unknown>>,
  opts: { liveSession?: boolean } = {},
) {
  const sessionStatus = { markSignedOut: vi.fn() };
  const analytics = {
    stackItemAdded: vi.fn(),
    stackEdited: vi.fn(),
    stackDeleted: vi.fn(),
    stackDownloaded: vi.fn(),
    stackTotalsSwitchChanged: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      // AECI-2474: the tier switch on, as on local dev and staging.
      { provide: MY_STACK_ON, useValue: true },
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      // The AECI-954 probe a 401 runs: by default no session survives.
      {
        provide: AuthService,
        useValue: {
          isConfigured: () => true,
          sessionSnapshot: vi.fn(async () => ({ signedIn: opts.liveSession ?? false })),
        },
      },
      { provide: SessionStatus, useValue: sessionStatus },
      {
        provide: AccountApi,
        useValue: {
          searchProducts: vi.fn(async () => ({ data: [] })),
          getStackMatches: vi.fn(async () => ({ data: [] })),
          ...api,
        },
      },
      { provide: Analytics, useValue: analytics },
    ],
  });
  const fixture = TestBed.createComponent(MyStackPage);
  return { fixture, analytics, sessionStatus, el: fixture.nativeElement as HTMLElement };
}

function httpError(status: number, code: string, details?: unknown): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code, details } } });
}

/** A list of `n` products in no group. */
function stackOf(n: number, groups = 0): MyStackResponse {
  return stack({
    items: Array.from({ length: n }, (_, i) => item(`item-${i}`, `Product ${i}`, null)),
    groups: Array.from({ length: groups }, (_, i) => ({
      id: `g-${i}`,
      label: `Group ${i}`,
      position: i,
    })),
  });
}

const text = (el: HTMLElement, id: string) =>
  (el.querySelector(`[data-testid="${id}"]`)?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function render(fixture: ReturnType<typeof setup>['fixture']): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();
  }
  fixture.detectChanges();
}

function headings(el: HTMLElement): string[] {
  return [...el.querySelectorAll('[data-testid="stack-group"] h3')].map(
    (h) => h.textContent?.trim() ?? '',
  );
}

function row(fixture: ReturnType<typeof setup>['fixture'], name: string): StackItemRow {
  const found = fixture.debugElement
    .queryAll(By.directive(StackItemRow))
    .find((d) => (d.nativeElement as HTMLElement).textContent?.includes(name));
  if (!found) throw new Error(`no row for ${name}`);
  return found.componentInstance as StackItemRow;
}

/** The group header menu for `label`. */
function groupMenu(fixture: ReturnType<typeof setup>['fixture'], label: string): RowActionsMenu {
  const found = fixture.debugElement
    .queryAll(By.directive(RowActionsMenu))
    .map((d) => d.componentInstance as RowActionsMenu)
    .find((m) => m.label() === `Actions for the ${label} group`);
  if (!found) throw new Error(`no menu for ${label}`);
  return found;
}

describe('MyStackPage (AECI-2507)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lists products under their groups, then "Ungrouped", with the vendor line', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);

    expect(headings(el)).toEqual(['Preconstruction', 'Field tools', 'Ungrouped']);
    expect(el.querySelector('[data-testid="stack-count"]')?.textContent).toContain('3 of 200');
    const link = el.querySelector<HTMLAnchorElement>('#stack-item-item-1');
    expect(link?.getAttribute('href')).toBe('/products/procore');
    expect(link?.textContent).toContain('Procore Inc');
    expect(el.textContent).toContain('No products in this group yet.');
  });

  // AECI-2661: mock-ups 3a and 3b put a help link under the lead. The help page exists
  // wherever this page does, so the link never opens a 404.
  it.each([
    ['empty', stack({ items: [], groups: [] })],
    ['populated', stack()],
  ])('links "How My stack works" to its help page when the list is %s', async (_, data) => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => data) });
    await render(fixture);

    const help = el.querySelector<HTMLAnchorElement>('[data-testid="stack-help-link"]');
    expect(help?.textContent?.trim()).toBe('How My stack works');
    expect(help?.getAttribute('href')).toBe('/docs/account/my-stack');
  });

  it('hides the "Ungrouped" heading until a group exists', async () => {
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stack({ groups: [], items: [item('item-1', 'Procore', null)] })),
    });
    await render(fixture);

    expect(headings(el)).toEqual([]);
    expect(el.querySelectorAll('[data-testid="stack-item"]')).toHaveLength(1);
    expect(el.querySelector('#stack-add-group-trigger')).toBeNull();
  });

  it('shows a product that left the catalog as "No longer listed", with no link', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);

    const li = [...el.querySelectorAll('[data-testid="stack-item"]')].find((x) =>
      x.textContent?.includes('Gone Tool'),
    );
    expect(li?.textContent).toContain('No longer listed');
    expect(li?.querySelector('a')).toBeNull();
  });

  it('shows the logo the read sends, and the initial tile when it sends none (AECI-2510)', async () => {
    const { fixture, el } = setup({
      getStack: vi.fn(async () =>
        stack({
          items: [
            item('item-1', 'Procore', PRECON, { logo_url: 'https://cdn.example.com/procore.png' }),
            item('item-3', 'Revit', PRECON),
          ],
        }),
      ),
    });
    await render(fixture);

    const img = el.querySelector<HTMLImageElement>('#stack-item-item-1 img');
    expect(img?.getAttribute('src')).toBe('https://cdn.example.com/procore.png');
    expect(el.querySelector('#stack-item-item-3 img')).toBeNull();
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

  it('shows the empty state, disables the downloads and hides the delete link', async () => {
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stack({ items: [], groups: [] })),
    });
    await render(fixture);

    expect(el.querySelector('aec-empty-state')?.textContent).toContain(
      'Add the software your firm uses.',
    );
    expect(el.querySelector('[data-testid="stack-list"]')).toBeNull();
    const csv = el.querySelector('[data-testid="stack-download-csv"]');
    expect(csv?.getAttribute('aria-disabled')).toBe('true');
    expect(csv?.tagName).toBe('BUTTON');
    expect(el.querySelector('[data-testid="stack-delete-trigger"]')).toBeNull();
  });

  it('offers "Move to" each other group, Ungrouped, then Remove last', async () => {
    const { fixture } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);

    const labels = (row(fixture, 'Procore') as unknown as { actions: () => { label: string }[] })
      .actions()
      .map((a) => a.label);
    expect(labels).toEqual(['Move to Field tools', 'Move to Ungrouped', 'Remove']);
  });

  it('turns a removed row into an undo line, and undo saves it into the same group', async () => {
    const after = stack({ items: stack().items.filter((i) => i.id !== 'item-1') });
    const removeStackItem = vi.fn(async () => after);
    const addStackItem = vi.fn(async () => stack());
    const { fixture, el, analytics } = setup({
      getStack: vi.fn(async () => stack()),
      removeStackItem,
      addStackItem,
    });
    await render(fixture);

    row(fixture, 'Procore').remove.emit();
    await render(fixture);

    expect(removeStackItem).toHaveBeenCalledWith('item-1');
    expect(analytics.stackEdited).toHaveBeenCalledWith({
      change: 'item_removed',
      item_count: 2,
      group_count: 2,
    });
    const undo = el.querySelector('[data-testid="stack-undo-line"]');
    expect(undo?.textContent).toContain('Removed Procore.');
    // In place: the first line of the Preconstruction group, where Procore was.
    const firstLine = el.querySelector('[data-testid="stack-group"] ul > li');
    expect(firstLine?.textContent).toContain('Removed Procore.');

    el.querySelector<HTMLButtonElement>('[data-testid="stack-undo"]')!.click();
    await render(fixture);

    expect(addStackItem).toHaveBeenCalledWith('p-item-1', PRECON);
    expect(el.querySelector('[data-testid="stack-undo-line"]')).toBeNull();
    expect(el.querySelector('[data-testid="stack-status"]')?.textContent).toContain(
      'Procore is back in your stack.',
    );
  });

  it('clears the undo line on the next action', async () => {
    const after = stack({ items: stack().items.filter((i) => i.id !== 'item-1') });
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stack()),
      removeStackItem: vi.fn(async () => after),
      moveStackItem: vi.fn(async () => after),
    });
    await render(fixture);
    row(fixture, 'Procore').remove.emit();
    await render(fixture);
    expect(el.querySelector('[data-testid="stack-undo-line"]')).not.toBeNull();

    row(fixture, 'Revit').move.emit(FIELD);
    await render(fixture);
    expect(el.querySelector('[data-testid="stack-undo-line"]')).toBeNull();
  });

  it('confirms a move on the moved row', async () => {
    const moved = stack({
      items: stack().items.map((i) => (i.id === 'item-3' ? { ...i, group_id: FIELD } : i)),
    });
    const moveStackItem = vi.fn(async () => moved);
    const { fixture, el, analytics } = setup({
      getStack: vi.fn(async () => stack()),
      moveStackItem,
    });
    await render(fixture);

    row(fixture, 'Revit').move.emit(FIELD);
    await render(fixture);

    expect(moveStackItem).toHaveBeenCalledWith('item-3', FIELD);
    expect(el.querySelector('[data-testid="stack-item-moved"]')?.textContent).toContain(
      'Moved to Field tools.',
    );
    expect(el.querySelector('[data-testid="stack-live"]')?.textContent).toContain(
      'Moved Revit to Field tools.',
    );
    expect(analytics.stackEdited).toHaveBeenCalledWith({
      change: 'item_moved',
      item_count: 3,
      group_count: 2,
    });
  });

  it('leaves Move up off the first group and Move down off the last', async () => {
    const { fixture } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);

    const ids = (label: string) =>
      groupMenu(fixture, label)
        .actions()
        .map((a) => a.id);
    expect(ids('Preconstruction')).toEqual(['rename', 'down', 'delete']);
    expect(ids('Field tools')).toEqual(['rename', 'up', 'delete']);
  });

  it('refuses a group name the reader already uses, before asking the API', async () => {
    const createStackGroup = vi.fn();
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()), createStackGroup });
    await render(fixture);

    el.querySelector<HTMLButtonElement>('[data-testid="stack-new-group"]')!.click();
    await render(fixture);
    const input = el.querySelector<HTMLInputElement>('#stack-new-group')!;
    expect(input.placeholder).toBe('Preconstruction');
    input.value = 'field TOOLS';
    input.dispatchEvent(new Event('input'));
    input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await render(fixture);

    expect(createStackGroup).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="stack-group-error"]')?.textContent).toContain(
      'You already have a group called Field tools.',
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('shows the API duplicate refusal (409 STACK_GROUP_DUPLICATE)', async () => {
    const createStackGroup = vi.fn(async () => {
      throw new HttpErrorResponse({
        status: 409,
        error: { error: { code: ApiErrorCode.STACK_GROUP_DUPLICATE } },
      });
    });
    // Another tab made "estimating" after this page loaded. The 409 re-reads the list
    // (AECI-2551), so the message names the group as stored, not the reader's typing.
    const withTheirs = stack({
      groups: [...stack().groups, { id: 'g-other-tab', label: 'estimating', position: 9 }],
    });
    const getStack = vi.fn(async () => stack());
    getStack.mockResolvedValueOnce(stack()).mockResolvedValue(withTheirs);
    const { fixture, el } = setup({ getStack, createStackGroup });
    await render(fixture);

    el.querySelector<HTMLButtonElement>('[data-testid="stack-new-group"]')!.click();
    await render(fixture);
    const input = el.querySelector<HTMLInputElement>('#stack-new-group')!;
    input.value = 'Estimating';
    input.dispatchEvent(new Event('input'));
    input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await render(fixture);

    expect(createStackGroup).toHaveBeenCalledWith('Estimating');
    expect(getStack).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[data-testid="stack-group-error"]')?.textContent).toContain(
      'You already have a group called estimating.',
    );
  });

  it('names no group when the re-read does not find the taken name (AECI-2551)', async () => {
    const createStackGroup = vi.fn(async () => {
      throw new HttpErrorResponse({
        status: 409,
        error: { error: { code: ApiErrorCode.STACK_GROUP_DUPLICATE } },
      });
    });
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()), createStackGroup });
    await render(fixture);
    el.querySelector<HTMLButtonElement>('[data-testid="stack-new-group"]')!.click();
    await render(fixture);
    const input = el.querySelector<HTMLInputElement>('#stack-new-group')!;
    input.value = 'Estimating';
    input.dispatchEvent(new Event('input'));
    input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await render(fixture);
    expect(el.querySelector('[data-testid="stack-group-error"]')?.textContent?.trim()).toBe(
      'You already have a group with that name.',
    );
  });

  it('deletes an empty group at once, with an undo line that adds it back', async () => {
    const without = stack({ groups: stack().groups.slice(0, 1) });
    const deleteStackGroup = vi.fn(async () => without);
    const createStackGroup = vi.fn(async () => stack());
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stack()),
      deleteStackGroup,
      createStackGroup,
    });
    await render(fixture);

    groupMenu(fixture, 'Field tools').picked.emit('delete');
    await render(fixture);

    expect(deleteStackGroup).toHaveBeenCalledWith(FIELD);
    expect(el.querySelector('[data-testid="stack-group-undo"]')?.textContent).toContain(
      'Deleted the group Field tools.',
    );
    el.querySelector<HTMLButtonElement>('[data-testid="stack-undo"]')!.click();
    await render(fixture);
    expect(createStackGroup).toHaveBeenCalledWith('Field tools');
    expect(el.querySelector('[data-testid="stack-group-undo"]')).toBeNull();
  });

  it('asks before deleting a group that holds products', async () => {
    const deleteStackGroup = vi.fn();
    const { fixture } = setup({ getStack: vi.fn(async () => stack()), deleteStackGroup });
    await render(fixture);

    groupMenu(fixture, 'Preconstruction').picked.emit('delete');
    await render(fixture);

    expect(deleteStackGroup).not.toHaveBeenCalled();
    const dialog = document.body.querySelector('[data-testid="stack-group-delete-dialog"]');
    expect(dialog?.textContent).toContain('Delete Preconstruction?');
    expect(dialog?.textContent).toContain('Its 2 products move to Ungrouped.');
  });

  it('shows "Works with N others" and the total from one matches read', async () => {
    const getStackMatches = vi.fn(async () => ({
      data: [
        {
          product_id: 'p-item-1',
          matches: [{ product: { id: 'p-item-3', name: 'Revit', slug: 'revit' }, agreement: null }],
        },
        {
          product_id: 'p-item-3',
          matches: [
            { product: { id: 'p-item-1', name: 'Procore', slug: 'procore' }, agreement: null },
          ],
        },
      ],
    }));
    const { fixture, el, analytics } = setup({
      getStack: vi.fn(async () => stack()),
      getStackMatches,
    });
    await render(fixture);

    expect(getStackMatches).toHaveBeenCalledTimes(1);
    // Listed products only: the unlisted one counts toward nothing.
    expect(getStackMatches).toHaveBeenCalledWith(['p-item-1', 'p-item-3']);
    const payoff = el.querySelector('[data-testid="stack-item-payoff"]');
    expect(payoff?.textContent?.replace(/\s+/g, ' ')).toContain('Works with 1 other in your stack');
    expect(
      el.querySelector('[data-testid="stack-payoff-total"]')?.textContent?.replace(/\s+/g, ' '),
    ).toContain('Your stack has 1 integration between its products.');
    // The match set never reaches analytics.
    expect(JSON.stringify(analytics.stackEdited.mock.calls)).not.toContain('p-item');
  });

  it('shows the "Filter your list" box from 15 products and filters by name', async () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      item(`item-${i}`, `Tool ${String.fromCharCode(65 + i)}`, null),
    );
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stack({ items: many, groups: [] })),
    });
    await render(fixture);

    const box = el.querySelector<HTMLInputElement>('[data-testid="stack-filter"]')!;
    expect(box).not.toBeNull();
    box.value = 'tool c';
    box.dispatchEvent(new Event('input'));
    await render(fixture);
    expect(el.querySelectorAll('[data-testid="stack-item"]')).toHaveLength(1);
  });

  // AECI-2476 D2: a header never claims rows the filter hides.
  it('while filtering, each group header reads "2 of 4 products"', async () => {
    const many = [
      ...Array.from({ length: 10 }, (_, i) => item(`g-${i}`, `Tool ${i}`, PRECON)),
      ...Array.from({ length: 5 }, (_, i) => item(`u-${i}`, `Kit ${i}`, null)),
    ];
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack({ items: many })) });
    await render(fixture);
    const counts = () =>
      [...el.querySelectorAll('[data-testid="stack-group-count"]')].map((c) =>
        (c.textContent ?? '').replace(/\s+/g, ' ').trim(),
      );
    expect(counts()).toEqual(['10 products', '0 products', '5 products']);

    const box = el.querySelector<HTMLInputElement>('[data-testid="stack-filter"]')!;
    box.value = 'tool 1';
    box.dispatchEvent(new Event('input'));
    await render(fixture);
    // Only Preconstruction holds a match. The groups with none hide.
    expect(counts()).toEqual(['1 of 10 products']);
  });

  // AECI-2476 D3: a box that hides never filters out of sight.
  it('clears the filter text when the list drops below 15 and the box hides', async () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      item(`item-${i}`, `Tool ${String.fromCharCode(65 + i)}`, null),
    );
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stack({ items: many, groups: [] })),
    });
    await render(fixture);
    const box = el.querySelector<HTMLInputElement>('[data-testid="stack-filter"]')!;
    box.value = 'tool c';
    box.dispatchEvent(new Event('input'));
    await render(fixture);
    expect(el.querySelectorAll('[data-testid="stack-item"]')).toHaveLength(1);

    const store = TestBed.inject(MyStackStore);
    store.stack.set(stack({ items: many.slice(0, 14), groups: [] }));
    await render(fixture);
    expect(el.querySelector('[data-testid="stack-filter"]')).toBeNull();
    expect(el.querySelectorAll('[data-testid="stack-item"]')).toHaveLength(14);

    // Back to 15: the box shows empty, and nothing is filtered by the old text.
    store.stack.set(stack({ items: many, groups: [] }));
    await render(fixture);
    expect(el.querySelector<HTMLInputElement>('[data-testid="stack-filter"]')?.value).toBe('');
    expect(el.querySelectorAll('[data-testid="stack-item"]')).toHaveLength(15);
  });

  // AECI-2476 D4: Enter on a result marked "In your stack" says why nothing was added.
  it('says "Already in your stack." for a saved result, in place of an earlier "Added"', async () => {
    const added = stack({ items: [...stack().items, item('item-9', 'Navisworks', null)] });
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stack()),
      addStackItem: vi.fn(async () => added),
    });
    await render(fixture);
    const box = fixture.debugElement.query(By.directive(ProductCombobox))
      .componentInstance as ProductCombobox;
    box.picked.emit({ id: 'p-item-9', name: 'Navisworks', slug: 'navisworks' } as never);
    await render(fixture);
    const status = () =>
      (el.querySelector('[data-testid="stack-add-status"]')?.textContent ?? '').trim();
    expect(status()).toBe('Added Navisworks to your stack.');

    box.savedPicked.emit({ id: 'p-item-1', name: 'Procore', slug: 'procore' } as never);
    await render(fixture);
    expect(status()).toBe('Already in your stack.');
    expect(el.querySelector('[data-testid="stack-live"]')?.textContent?.trim()).toBe(
      'Already in your stack.',
    );
  });

  // AECI-2476 C3: one totals control on the page, in the Privacy card.
  it('with the first-save notice open, shows the totals control once, in the Privacy card', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);
    TestBed.inject(MyStackStore).noticeOpen.set(true);
    await render(fixture);

    const notice = el.querySelector('[data-testid="stack-notice"]');
    expect(notice).not.toBeNull();
    const controls = el.querySelectorAll('aec-stack-totals-control');
    expect(controls).toHaveLength(1);
    expect(controls[0]!.closest('[data-testid="stack-privacy"]')).not.toBeNull();
    expect(notice?.textContent).toContain('You can leave the totals under Privacy on this page.');
  });

  it('has no filter box under 15 products', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);
    expect(el.querySelector('[data-testid="stack-filter"]')).toBeNull();
  });

  it('words groups as general groups, never an office or a location (§5)', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()) });
    await render(fixture);
    el.querySelector<HTMLButtonElement>('[data-testid="stack-new-group"]')!.click();
    await render(fixture);

    const text = (el.textContent ?? '').toLowerCase();
    for (const word of ['office', 'location', 'branch']) {
      expect(text).not.toContain(word);
    }
  });
  // ─── AECI-2551: edge cases from the pre-launch test ─────────────────────────

  it('at 200 products, says the stack is full and ties it to the add box', async () => {
    const { fixture, el } = setup({ getStack: vi.fn(async () => stackOf(STACK_MAX_ITEMS)) });
    await render(fixture);

    const hint = el.querySelector('#stack-add-hint')!;
    expect(hint.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Your stack is full. Remove a product to add another.',
    );
    expect(hint.textContent).not.toContain('Keep typing');
    const input = el.querySelector<HTMLInputElement>('#stack-add-product')!;
    // Angular Aria's combobox marks itself disabled with `aria-disabled`.
    expect(input.disabled || input.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(input.getAttribute('aria-describedby')).toContain('stack-add-hint');
  });

  it('at 20 groups, says so and ties it to "New group", which stays focusable', async () => {
    const { fixture, el } = setup({
      getStack: vi.fn(async () => stackOf(3, STACK_MAX_GROUPS)),
    });
    await render(fixture);

    const button = el.querySelector<HTMLButtonElement>('[data-testid="stack-new-group"]')!;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-describedby')).toBe('stack-groups-full');
    expect(text(el, 'stack-groups-full')).toBe('You can have up to 20 groups.');
    button.click();
    await render(fixture);
    expect(el.querySelector('[data-testid="stack-new-group-form"]')).toBeNull();
  });

  it('a move into a group another tab deleted re-reads the list and says so', async () => {
    const withoutField = stack({ groups: stack().groups.filter((g) => g.id !== FIELD) });
    const getStack = vi.fn(async () => stack());
    getStack.mockResolvedValueOnce(stack()).mockResolvedValue(withoutField);
    const moveStackItem = vi.fn(async () => {
      throw httpError(404, 'NOT_FOUND');
    });
    const { fixture, el } = setup({ getStack, moveStackItem });
    await render(fixture);

    row(fixture, 'Revit').move.emit(FIELD);
    await render(fixture);

    expect(getStack).toHaveBeenCalledTimes(2);
    expect(headings(el)).toEqual(['Preconstruction', 'Ungrouped']);
    expect(text(el, 'stack-edit-error')).toBe(
      'Your stack changed in another tab. This page now shows the latest version.',
    );
  });

  it('a 422 from another tab filling the stack re-reads it, and the box says why', async () => {
    const getStack = vi.fn(async () => stack());
    getStack
      .mockResolvedValueOnce(stackOf(STACK_MAX_ITEMS - 1))
      .mockResolvedValue(stackOf(STACK_MAX_ITEMS));
    const addStackItem = vi.fn(async () => {
      throw httpError(422, 'STACK_LIMIT', { limit: 'items', max: STACK_MAX_ITEMS });
    });
    const { fixture, el } = setup({ getStack, addStackItem });
    await render(fixture);
    fixture.debugElement
      .query(By.directive(ProductCombobox))
      .componentInstance.picked.emit({ id: 'p-new', name: 'New One', slug: 'new-one' });
    await render(fixture);

    expect(getStack).toHaveBeenCalledTimes(2);
    expect(text(el, 'stack-count')).toBe('200 of 200 products');
    expect(text(el, 'stack-add-hint')).toBe('Your stack is full. Remove a product to add another.');
  });

  it('a 429 says to wait a minute', async () => {
    const removeStackItem = vi.fn(async () => {
      throw httpError(429, 'RATE_LIMITED');
    });
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()), removeStackItem });
    await render(fixture);
    row(fixture, 'Revit').remove.emit();
    await render(fixture);
    expect(text(el, 'stack-edit-error')).toBe(
      'Too many changes in a short time. Wait a minute, then try again.',
    );
  });

  it('a write whose session ended shows one sign-in step, not "Try again"', async () => {
    const removeStackItem = vi.fn(async () => {
      throw httpError(401, 'UNAUTHENTICATED');
    });
    const { fixture, el, sessionStatus } = setup({
      getStack: vi.fn(async () => stack()),
      removeStackItem,
    });
    await render(fixture);
    row(fixture, 'Revit').remove.emit();
    await render(fixture);

    expect(removeStackItem).toHaveBeenCalledTimes(1);
    expect(el.querySelectorAll('[data-testid="stack-session-ended"]')).toHaveLength(1);
    expect(text(el, 'stack-session-ended')).toBe('Your session has ended. Sign in again');
    expect(el.querySelector('[data-testid="stack-edit-error"]')).toBeNull();
    expect(sessionStatus.markSignedOut).toHaveBeenCalled();
  });

  it('a 401 the browser can repair retries once and saves', async () => {
    const removeStackItem = vi.fn(async () => stack());
    removeStackItem.mockRejectedValueOnce(httpError(401, 'UNAUTHENTICATED'));
    const { fixture, el, sessionStatus } = setup(
      { getStack: vi.fn(async () => stack()), removeStackItem },
      { liveSession: true },
    );
    await render(fixture);
    row(fixture, 'Revit').remove.emit();
    await render(fixture);

    expect(removeStackItem).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[data-testid="stack-session-ended"]')).toBeNull();
    expect(el.querySelector('[data-testid="stack-undo-line"]')).not.toBeNull();
    expect(sessionStatus.markSignedOut).not.toHaveBeenCalled();
  });

  it('downloads the file the API sent, under its own name', async () => {
    const blob = new Blob(['\uFEFFproduct_name\r\n'], { type: 'text/csv' });
    const downloadStack = vi.fn(
      async () =>
        new HttpResponse({
          body: blob,
          headers: new HttpHeaders({
            'Content-Disposition': 'attachment; filename="my-stack-2026-12-15.csv"',
          }),
        }),
    );
    const createObjectURL = vi.fn(() => 'blob:stack');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const clicked: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this.download);
    });
    const { fixture, el, analytics } = setup({
      getStack: vi.fn(async () => stack()),
      downloadStack,
    });
    await render(fixture);

    el.querySelector<HTMLButtonElement>('[data-testid="stack-download-csv"]')!.click();
    await render(fixture);

    expect(downloadStack).toHaveBeenCalledWith('csv');
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clicked).toEqual(['my-stack-2026-12-15.csv']);
    expect(analytics.stackDownloaded).toHaveBeenCalledWith({
      format: 'csv',
      item_count: 3,
      group_count: 2,
    });
    click.mockRestore();
  });

  it('a download whose session ended saves no file and offers sign-in', async () => {
    const downloadStack = vi.fn(async () => {
      throw httpError(401, 'UNAUTHENTICATED');
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()), downloadStack });
    await render(fixture);
    el.querySelector<HTMLButtonElement>('[data-testid="stack-download-json"]')!.click();
    await render(fixture);

    expect(click).not.toHaveBeenCalled();
    expect(text(el, 'stack-session-ended')).toBe('Your session has ended. Sign in again');
    expect(el.querySelector('[data-testid="stack-download-error"]')).toBeNull();
    click.mockRestore();
  });

  it('a download that fails another way says so under the buttons', async () => {
    const downloadStack = vi.fn(async () => {
      throw httpError(500, 'INTERNAL');
    });
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()), downloadStack });
    await render(fixture);
    el.querySelector<HTMLButtonElement>('[data-testid="stack-download-csv"]')!.click();
    await render(fixture);
    expect(text(el, 'stack-download-error')).toBe('Could not download your stack. Try again.');
    expect(
      el.querySelector('[data-testid="stack-download-csv"]')?.getAttribute('aria-describedby'),
    ).toBe('stack-download-error');
  });

  it('the group form counts code points, says when a name is too long, and never cuts it', async () => {
    const createStackGroup = vi.fn(async () => stack());
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()), createStackGroup });
    await render(fixture);
    el.querySelector<HTMLButtonElement>('[data-testid="stack-new-group"]')!.click();
    await render(fixture);
    const input = el.querySelector<HTMLInputElement>('#stack-new-group')!;
    expect(input.hasAttribute('maxlength')).toBe(false);

    // 40 emoji are 80 UTF-16 units and 40 characters: fine.
    input.value = '🧰'.repeat(40);
    input.dispatchEvent(new Event('input'));
    await render(fixture);
    expect(el.querySelector('[data-testid="stack-group-error"]')).toBeNull();

    input.value = '🧰'.repeat(41);
    input.dispatchEvent(new Event('input'));
    await render(fixture);
    expect(text(el, 'stack-group-error')).toBe(
      'Group names can be up to 40 characters. This one has 41.',
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.value).toBe('🧰'.repeat(41));
    input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await render(fixture);
    expect(createStackGroup).not.toHaveBeenCalled();
  });

  it('the group form refuses a name with no visible character', async () => {
    const createStackGroup = vi.fn(async () => stack());
    const { fixture, el } = setup({ getStack: vi.fn(async () => stack()), createStackGroup });
    await render(fixture);
    el.querySelector<HTMLButtonElement>('[data-testid="stack-new-group"]')!.click();
    await render(fixture);
    const input = el.querySelector<HTMLInputElement>('#stack-new-group')!;
    input.value = '\u200b\u200b';
    input.dispatchEvent(new Event('input'));
    input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await render(fixture);
    expect(text(el, 'stack-group-error')).toBe(
      'Enter a group name with at least one letter, number or symbol.',
    );
    expect(createStackGroup).not.toHaveBeenCalled();
  });
});
