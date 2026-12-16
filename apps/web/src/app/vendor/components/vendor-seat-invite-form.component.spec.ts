import { provideHttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VendorApi } from '../vendor-api';
import { VENDOR_SEATS_FIXTURE } from '../vendor-fixtures';
import { VendorPortalStore } from '../vendor-portal-store';
import { VendorSeatInviteForm } from './vendor-seat-invite-form';

/**
 * `VendorSeatInviteForm` (AECI-664). AECI-1858: the "Invite sent to" line is the
 * form's live region. A `role="status"` inserted with its text already in place is
 * not announced, so the region is mounted, empty, from the first render, and a sent
 * invite only changes its text.
 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

describe('VendorSeatInviteForm', () => {
  let inviteSeat: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    inviteSeat = vi.fn().mockResolvedValue({ invite: {} });
    const getSeats = vi.fn().mockResolvedValue({
      seats: VENDOR_SEATS_FIXTURE,
      pending_invites: [],
      can_manage_seats: true,
    });
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        { provide: VendorApi, useValue: { getSeats, inviteSeat } as Partial<VendorApi> },
        VendorPortalStore,
      ],
    });
  });

  afterEach(() => vi.restoreAllMocks());

  async function render(): Promise<ComponentFixture<VendorSeatInviteForm>> {
    const fixture = TestBed.createComponent(VendorSeatInviteForm);
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();
    return fixture;
  }

  async function invite(fixture: ComponentFixture<VendorSeatInviteForm>, address: string) {
    const el = fixture.nativeElement as HTMLElement;
    const input = el.querySelector('#seat-invite-email') as HTMLInputElement;
    input.value = address;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    await flush();
    fixture.detectChanges();
  }

  const status = (fixture: ComponentFixture<unknown>) =>
    (fixture.nativeElement as HTMLElement).querySelector('[data-testid="seat-invite-status"]');
  const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

  it('mounts an empty status region before any invite is sent', async () => {
    const fixture = await render();
    const region = status(fixture);
    expect(region?.getAttribute('role')).toBe('status');
    expect(text(region)).toBe('');
    expect(region?.classList.contains('mt-2')).toBe(false);
  });

  it('fills the region that was already mounted when the invite goes out', async () => {
    const fixture = await render();
    const region = status(fixture);

    await invite(fixture, 'sam@example.test');

    expect(inviteSeat).toHaveBeenCalledWith('sam@example.test');
    expect(status(fixture)).toBe(region);
    expect(text(region)).toBe('Invite sent to sam@example.test');
    expect(region?.classList.contains('mt-2')).toBe(true);
  });

  it('empties the same region when the owner starts typing the next address', async () => {
    const fixture = await render();
    const region = status(fixture);
    await invite(fixture, 'sam@example.test');

    const input = (fixture.nativeElement as HTMLElement).querySelector(
      '#seat-invite-email',
    ) as HTMLInputElement;
    input.value = 'p';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(status(fixture)).toBe(region);
    expect(text(region)).toBe('');
  });
});
