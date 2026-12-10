import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import { MY_STACK_ON } from '../account/stack/my-stack-flag';
import { AdminStatus } from '../admin/admin-status';
import { AuthService } from '../auth/auth.service';
import { SessionStatus } from '../auth/session-status';
import { VendorStatus } from '../vendor/vendor-status';

import { NavMenuAccount } from './nav-menu-account';

/**
 * The mobile menu's account block (AECI-1775). AECI-2501 adds "My stack" between
 * Account and the portal doors, only while the tier's My stack switch is on
 * (`MY_STACK_ON`, `docs/MY_STACK_SPEC.md` §1 and §6, mock-up 6c).
 */
describe('NavMenuAccount My stack link (AECI-2501)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function render(myStackOn: boolean, isAdmin = true): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: MY_STACK_ON, useValue: myStackOn },
        { provide: AuthService, useValue: {} },
        {
          provide: SessionStatus,
          useValue: {
            signedIn: signal(true),
            email: signal<string | null>(null),
            avatarUrl: signal<string | null>(null),
            fullName: signal<string | null>(null),
          },
        },
        { provide: AdminStatus, useValue: { isAdmin: signal(isAdmin) } },
        { provide: VendorStatus, useValue: { isVendor: signal(false) } },
      ],
    });
    const fixture = TestBed.createComponent(NavMenuAccount);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function doors(el: HTMLElement): string[] {
    return [...el.querySelectorAll('a, button')].map((n) => n.textContent!.trim());
  }

  it('lists My stack between Account and Admin portal while the switch is on', () => {
    const el = render(true);
    const link = el.querySelector<HTMLAnchorElement>('[data-testid="nav-menu-my-stack"]');
    expect(link?.getAttribute('href')).toBe('/account/stack');
    expect(doors(el)).toEqual(['Account', 'My stack', 'Admin portal', 'Sign out']);
  });

  it('has no My stack link while the switch is off', () => {
    const el = render(false);
    expect(el.querySelector('[data-testid="nav-menu-my-stack"]')).toBeNull();
    expect(el.textContent).not.toContain('My stack');
  });
});
