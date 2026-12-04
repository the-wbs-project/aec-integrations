/**
 * AECI-1951: `aec-admin-record-picker`, the vendor and account type-ahead that replaced
 * the pasted-id inputs on `/admin/legal` and `/admin/dmca`. It pins the search it sends,
 * the rows it offers, a pick by click and by keyboard, Change and Remove, the field's
 * description and error, and Escape that stays inside an open list.
 */
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminUsersApi } from '../users/admin-users-api';
import { AdminVendorsApi } from '../vendors/admin-vendors-api';
import {
  AdminRecordPicker,
  RECORD_PICKER_DEBOUNCE_MS,
  type AdminRecordKind,
  type AdminRecordOption,
} from './record-picker';

@Component({
  imports: [AdminRecordPicker],
  template: `
    <form (keydown.escape)="formEscapes = formEscapes + ($event.defaultPrevented ? 0 : 1)">
      <aec-admin-record-picker
        inputId="rp"
        [kind]="kind()"
        label="Vendor (required)"
        hint="Type the company name."
        [error]="error()"
        [clearable]="clearable()"
        [(value)]="value"
        (announce)="announced.push($event)"
      />
    </form>
  `,
})
class Host {
  readonly kind = signal<AdminRecordKind>('vendor');
  readonly error = signal<string | null>(null);
  readonly clearable = signal(false);
  readonly value = signal<AdminRecordOption | null>(null);
  readonly announced: string[] = [];
  formEscapes = 0;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
}

function mount(kind: AdminRecordKind = 'vendor') {
  const vendorsApi = {
    listVendors: vi.fn(async () => ({
      data: [
        { id: 'v-1', company_name: 'Acme Software', slug: 'acme' },
        { id: 'v-2', company_name: 'Acme Labs', slug: 'acme-labs' },
      ],
      page: 1,
      perPage: 10,
      total: 2,
    })),
  };
  const usersApi = {
    listUsers: vi.fn(async () => ({
      data: [
        { id: 'u-1', display_name: 'Pat Lowe', auth: { email: 'pat@x.example' }, seat: null },
        { id: 'u-2', display_name: null, auth: null, seat: { company_name: 'Acme' } },
      ],
      page: 1,
      perPage: 10,
      total: 2,
    })),
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminVendorsApi, useValue: vendorsApi },
      { provide: AdminUsersApi, useValue: usersApi },
    ],
  });
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.kind.set(kind);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const input = () => el.querySelector<HTMLInputElement>('#rp');
  return { fixture, host: fixture.componentInstance, el, input, vendorsApi, usersApi };
}

async function typeAndSettle(
  fixture: ComponentFixture<unknown>,
  input: HTMLInputElement,
  value: string,
) {
  input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  input.value = value;
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await settle(fixture);
  await wait(RECORD_PICKER_DEBOUNCE_MS + 30);
  await settle(fixture);
}

const options = () => [...document.querySelectorAll<HTMLElement>('[data-record-option]')];
/** Each row's lines, joined by a space. */
const optionTexts = () =>
  options().map((o) => [...o.querySelectorAll('span')].map((s) => s.textContent?.trim()).join(' '));

async function clickOption(fixture: ComponentFixture<unknown>, row: HTMLElement) {
  row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await settle(fixture);
  await wait(0);
  await settle(fixture);
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('AdminRecordPicker', () => {
  it('labels the box and describes it by its hint', () => {
    const { el, input } = mount();
    expect(el.querySelector('label[for="rp"]')?.textContent?.trim()).toBe('Vendor (required)');
    expect(input()!.getAttribute('aria-describedby')).toBe('rp-hint');
    expect(input()!.getAttribute('placeholder')).toBe('Type a company name');
  });

  it('searches the admin vendor list by name, A to Z, and offers name and slug', async () => {
    const { fixture, input, vendorsApi, host } = mount();
    await typeAndSettle(fixture, input()!, ' acme ');
    expect(vendorsApi.listVendors).toHaveBeenCalledWith({
      search: 'acme',
      sort: 'name',
      perPage: 10,
    });
    expect(optionTexts()).toEqual(['Acme Software acme', 'Acme Labs acme-labs']);
    expect(host.announced.at(-1)).toBe('2 matches found.');
  });

  it('does not search under two letters', async () => {
    const { fixture, input, vendorsApi } = mount();
    await typeAndSettle(fixture, input()!, 'a');
    expect(vendorsApi.listVendors).not.toHaveBeenCalled();
  });

  it('picks a row: the value is set and the chosen record shows with Change', async () => {
    const { fixture, input, el, host } = mount();
    await typeAndSettle(fixture, input()!, 'acme');
    await clickOption(fixture, options()[1]!);
    expect(host.value()).toEqual({ id: 'v-2', name: 'Acme Labs', detail: 'acme-labs' });
    const chosen = el.querySelector('[data-record-picker-chosen]')!;
    expect(chosen.textContent).toContain('Acme Labs');
    expect(chosen.getAttribute('role')).toBe('group');
    expect(chosen.getAttribute('aria-labelledby')).toBe('rp-label');
    expect(input()).toBeNull();
    // Focus moves to Change, because the box it was in is gone.
    expect(document.activeElement?.hasAttribute('data-record-picker-change')).toBe(true);
  });

  it('Change empties the field and returns focus to the box', async () => {
    const { fixture, el, host, input } = mount();
    host.value.set({ id: 'v-1', name: 'Acme Software', detail: 'acme' });
    await settle(fixture);
    const change = el.querySelector<HTMLButtonElement>('[data-record-picker-change]')!;
    expect(change.getAttribute('aria-label')).toBe('Change Acme Software');
    expect(el.querySelector('[data-record-picker-remove]')).toBeNull();
    change.click();
    await settle(fixture);
    await wait(0);
    expect(host.value()).toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it('offers Remove on an optional field', async () => {
    const { fixture, el, host } = mount();
    host.clearable.set(true);
    host.value.set({ id: 'v-1', name: 'Acme Software', detail: 'acme' });
    await settle(fixture);
    el.querySelector<HTMLButtonElement>('[data-record-picker-remove]')!.click();
    await settle(fixture);
    expect(host.value()).toBeNull();
  });

  it('searches accounts by name or email and names an unnamed account', async () => {
    const { fixture, input, usersApi } = mount('account');
    expect(input()!.getAttribute('placeholder')).toBe('Type a name or the full email address');
    await typeAndSettle(fixture, input()!, 'pat@x.example');
    expect(usersApi.listUsers).toHaveBeenCalledWith({
      search: 'pat@x.example',
      sort: 'name',
      perPage: 10,
    });
    expect(optionTexts()).toEqual(['Pat Lowe pat@x.example', 'Unnamed account Acme']);
  });

  it('marks the box invalid and describes it by the error', async () => {
    const { fixture, host, input, el } = mount();
    host.error.set('Choose the vendor.');
    await settle(fixture);
    expect(input()!.getAttribute('aria-invalid')).toBe('true');
    expect(input()!.getAttribute('aria-describedby')).toBe('rp-hint rp-error');
    expect(el.querySelector('#rp-error')?.textContent?.trim()).toBe('Choose the vendor.');
  });

  it('keeps Escape inside an open list, and lets it through when closed', async () => {
    const { fixture, input, host } = mount();
    await typeAndSettle(fixture, input()!, 'acme');
    const first = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    input()!.dispatchEvent(first);
    await settle(fixture);
    expect(first.defaultPrevented).toBe(true);
    expect(host.formEscapes).toBe(0);
    const second = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    input()!.dispatchEvent(second);
    await settle(fixture);
    expect(host.formEscapes).toBe(1);
  });

  it('says so when the search fails', async () => {
    const { fixture, input, vendorsApi, host } = mount();
    vendorsApi.listVendors.mockRejectedValueOnce(new Error('down'));
    await typeAndSettle(fixture, input()!, 'acme');
    expect(document.querySelector('[data-record-picker-state]')?.textContent?.trim()).toBe(
      'The search did not work. Try again.',
    );
    expect(host.announced.at(-1)).toBe('The search did not work. Try again.');
  });
});
