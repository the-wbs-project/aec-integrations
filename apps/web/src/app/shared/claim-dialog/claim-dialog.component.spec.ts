/**
 * The claim dialog shell (`claim-dialog.ts`) and its trigger (AECI-1293,
 * `docs/VENDOR_PROGRAM_PAGE_SPEC.md` §15). The steps are pinned in
 * `claim-dialog-flow.component.spec.ts`; which control opens it with which plan in
 * `shared/plan-cta/*.component.spec.ts`.
 */
import { ApplicationRef, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountApi } from '../../account/account-api';
import { Analytics } from '../../analytics/analytics';
import { SessionStatus } from '../../auth/session-status';
import { RequestsApi } from '../../requests/requests-api';
import { ClaimDialog } from './claim-dialog';
import { ClaimDialogTrigger } from './claim-dialog-trigger';
import { CLAIM_DIALOG_FALLBACK_HREF, ClaimDialogService } from './claim-dialog.service';

function mount() {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: SessionStatus, useValue: { email: signal(null) } },
      { provide: AccountApi, useValue: { getProfile: vi.fn() } },
      { provide: RequestsApi, useValue: { submitClaim: vi.fn(), submitListing: vi.fn() } },
      {
        provide: Analytics,
        useValue: { claimDialogStep: vi.fn(), claimRequested: vi.fn(), listingRequested: vi.fn() },
      },
    ],
  });
  return TestBed.inject(ClaimDialogService);
}

const panel = () => document.querySelector('[data-testid="claim-dialog"]');
const stable = () => TestBed.inject(ApplicationRef).whenStable();

describe('ClaimDialog', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => document.querySelector('.cdk-overlay-container')?.remove());

  // The first click lands before the deferred dialog exists; it opens itself.
  it('opens on its first render, named by its title, at step 1', async () => {
    const service = mount();
    service.open({ page: 'vendor_program', entry: 'top' });
    TestBed.createComponent(ClaimDialog).detectChanges();
    await stable();
    const dialog = document.querySelector('[role="dialog"]')!;
    const title = panel()!.querySelector('h2')!;
    // AECI-1364: a claim is on the company; it is unnamed on the Find step.
    expect(title.textContent?.trim()).toBe('Claim your company');
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    // Copy ruling 2026-10-12: free, and approval sets up the account.
    expect(title.nextElementSibling?.textContent?.trim()).toBe(
      'Claiming is free. We set up your account when we approve your claim.',
    );
    expect(panel()!.querySelector('h3')?.textContent?.trim()).toBe('Find your listing');
  });

  // AECI-1364: "Claim <Company>" once the flow names the company.
  it('titles itself with the company once it is known, and resets on the next open', async () => {
    const service = mount();
    service.open({ page: 'vendor_program', entry: 'top' });
    const fixture = TestBed.createComponent(ClaimDialog);
    fixture.detectChanges();
    await stable();
    service.setCompany('Acme Software');
    fixture.detectChanges();
    await stable();
    expect(panel()!.querySelector('h2')!.textContent?.trim()).toBe('Claim Acme Software');
    service.close();
    service.open({ page: 'vendor_program', entry: 'top' });
    expect(service.company()).toBeNull();
  });

  // AECI-1705: the typed-in path is a request to be listed, not a claim.
  it('titles the typed-in path as a listing request, and resets on the next open', async () => {
    const service = mount();
    service.open({ page: 'vendor_program', entry: 'top', start: 'typed' });
    const fixture = TestBed.createComponent(ClaimDialog);
    fixture.detectChanges();
    await stable();
    fixture.detectChanges();
    await stable();
    expect(service.typed()).toBe(true);
    expect(panel()!.querySelector('h2')!.textContent?.trim()).toBe('Ask us to list your product');
    expect(
      panel()!
        .querySelector('[data-testid="claim-dialog-description"]')!
        .textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe(
      "We'll check it against our listing conditions. If we add it, we'll email you a link to claim it.",
    );
    service.close();
    expect(service.typed()).toBe(false);
  });

  it('is a full-screen sheet below sm and a centred panel from sm', async () => {
    const service = mount();
    service.open({ page: 'docs_plans', entry: 'top' });
    TestBed.createComponent(ClaimDialog).detectChanges();
    await stable();
    const classes = panel()!.classList;
    for (const c of [
      'h-dvh',
      'w-screen',
      'sm:h-auto',
      'sm:max-h-[85vh]',
      // AECI-1770: the shared dialog surface, and its below-sm full-screen modifier.
      'aec-dialog',
      'max-sm:rounded-none',
      'max-sm:border-0',
      'max-sm:shadow-none',
    ]) {
      expect(classes, c).toContain(c);
    }
  });

  it('closes from the close button and reports the close', async () => {
    const service = mount();
    const fixture = TestBed.createComponent(ClaimDialog);
    fixture.detectChanges();
    await stable();
    expect(panel()).toBeNull();
    service.open({ page: 'docs_plans', entry: 'top' });
    await stable();
    expect(panel()).not.toBeNull();
    (panel()!.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
    for (let i = 0; i < 40 && service.isOpen(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await stable();
    }
    expect(service.isOpen()).toBe(false);
  });

  it('closes on Escape', async () => {
    const service = mount();
    service.open({ page: 'docs_plans', entry: 'top' });
    TestBed.createComponent(ClaimDialog).detectChanges();
    await stable();
    panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    for (let i = 0; i < 40 && service.isOpen(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await stable();
    }
    expect(service.isOpen()).toBe(false);
  });
});

@Component({
  imports: [ClaimDialogTrigger],
  template: `<a [href]="href" aecClaimDialogTrigger="card" aecClaimDialogPage="vendor_program"
    >Start with Managed</a
  >`,
})
class TriggerHost {
  protected readonly href = CLAIM_DIALOG_FALLBACK_HREF;
}

describe('ClaimDialogTrigger', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function render(hosted: boolean) {
    const service = mount();
    if (hosted) service.attachHost();
    const fixture = TestBed.createComponent(TriggerHost);
    fixture.detectChanges();
    return { service, link: (fixture.nativeElement as HTMLElement).querySelector('a')! };
  }

  // 2026-10-12: Find your product was removed from /vendor-program, so the no-JS
  // target is the search page, where the header search box falls back too.
  it('keeps the absolute no-JS target, the search page', () => {
    const { link } = render(true);
    expect(link.getAttribute('href')).toBe('/search');
  });

  // AECI-1365: "Start with Managed" still opens the dialog, with no plan seed.
  it('opens the dialog with its entry and page on a plain click', () => {
    const { service, link } = render(true);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(service.opening()).toEqual({ page: 'vendor_program', entry: 'card' });
  });

  it('leaves the link alone with no host, or on a new-tab click', () => {
    for (const [hosted, init] of [
      [false, {}],
      [true, { ctrlKey: true }],
    ] as const) {
      TestBed.resetTestingModule();
      const { service, link } = render(hosted);
      let prevented: boolean | null = null;
      link.addEventListener('click', (e) => {
        prevented = e.defaultPrevented;
        e.preventDefault();
      });
      link.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }),
      );
      expect(prevented).toBe(false);
      expect(service.isOpen()).toBe(false);
    }
  });
});
