import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import { MY_STACK_ON } from '../account/stack/my-stack-flag';
import { AdminStatus } from '../admin/admin-status';
import { AdminSummaryStore } from '../admin/admin-summary.store';
import { AuthService } from '../auth/auth.service';
import { SessionStatus } from '../auth/session-status';
import { VendorStatus } from '../vendor/vendor-status';

import { UserMenu } from './user-menu';

/**
 * The user-menu trigger (AECI-259). The dropdown panel renders into a CDK
 * overlay that only mounts on click, and opening it needs a real signed-in
 * session, which no unit/e2e harness can fake — the same constraint that keeps
 * `SiteHeader`'s coverage at the component-spec level. So the menu items
 * (Account / Admin portal / Vendor portal / Sign out) are verified manually and
 * on staging, not in an automated overlay-open test. Here we pin the
 * always-rendered trigger: its accessible name, popup semantics, and the
 * operator-backlog badge (AECI-922: the sum of the three Operations queues).
 *
 * The badge lives here again. It sat on the header's "More" overflow trigger
 * while that menu carried the `/admin` IA; when the menu was retired the badge
 * followed the Admin door back to this control, which is the only always-visible
 * signed-in affordance at `lg+`.
 *
 * The load-bearing guarantee across every case below: **nothing role-gated may
 * render until the client-side probe resolves.** This header is server-rendered
 * into URL-keyed cached HTML, so an `/admin` href or a badge baked in at SSR
 * would leak to the next visitor of that URL (§8). `AdminStatus`/`VendorStatus`
 * both report `false` during SSR, and the "neutral by default" case pins that.
 */
describe('UserMenu trigger', () => {
  let isAdmin: ReturnType<typeof signal<boolean>>;
  let isVendor: ReturnType<typeof signal<boolean>>;
  let avatarUrl: ReturnType<typeof signal<string | null>>;

  beforeEach(() => {
    isAdmin = signal(false);
    isVendor = signal(false);
    avatarUrl = signal<string | null>(null);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthService, useValue: {} },
        // Stubbed for the same reason the two status services below are: the
        // AECI-850 identity block inside the panel injects this, and the real
        // SessionStatus would fire its afterNextRender probe against the empty
        // AuthService above. Null photo + null name is the magic-link shape.
        {
          provide: SessionStatus,
          useValue: {
            signedIn: signal(true),
            email: signal<string | null>(null),
            avatarUrl,
            fullName: signal<string | null>(null),
          },
        },
        AdminSummaryStore,
        // Stubbing the two status services (as site-header stubs SessionStatus)
        // severs the real RoleStatus → SessionStatus → AuthService probe chain,
        // so the empty AuthService stub above never hits the afterNextRender
        // `isConfigured()` call — and no spec touches HttpClient.
        { provide: AdminStatus, useValue: { isAdmin, ensureProbed: () => Promise.resolve() } },
        { provide: VendorStatus, useValue: { isVendor } },
      ],
    });
  });

  function render() {
    const fixture = TestBed.createComponent(UserMenu);
    fixture.detectChanges();
    return fixture;
  }

  function trigger(el: HTMLElement): HTMLButtonElement {
    return el.querySelector('button[brnPopoverTrigger]') ?? el.querySelector('button')!;
  }

  /** Seed the review queue only. The badge shows `operationsTotal()` since
   *  AECI-922, and with the other two queues unseeded (null → 0) that total IS
   *  this number — so every existing expectation still reads as written. The
   *  sum-of-three behaviour has its own test below. */
  function seed(count: number): void {
    TestBed.inject(AdminSummaryStore).seed({ reviews: count });
  }

  it('renders a labelled, button-type trigger with collapsed popup semantics', () => {
    const el = render().nativeElement as HTMLElement;
    const button = trigger(el);
    expect(button.getAttribute('type')).toBe('button');
    expect(button.getAttribute('aria-label')).toBe('Account menu');
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('is badge-free and role-neutral before the probe resolves', () => {
    seed(7); // a count alone must not reveal anything — isAdmin() is still false
    const el = render().nativeElement as HTMLElement;
    const button = trigger(el);
    expect(button.querySelector('span[aria-hidden="true"]')).toBeNull();
    expect(button.querySelector('span.sr-only')).toBeNull();
    expect(button.getAttribute('aria-describedby')).toBeNull();
  });

  it('shows the operator-backlog badge once the visitor is a known admin', () => {
    const fixture = render();
    seed(3);
    isAdmin.set(true);
    fixture.detectChanges();

    const button = trigger(fixture.nativeElement as HTMLElement);
    expect(button.querySelector('span[aria-hidden="true"]')?.textContent?.trim()).toBe('3');
    // The count is announced, not conveyed by the coloured dot alone.
    expect(button.getAttribute('aria-describedby')).toBe('aec-user-menu-pending');
    expect(button.querySelector('#aec-user-menu-pending')?.textContent?.trim()).toBe(
      '3 items awaiting action',
    );
  });

  // AECI-922. The header badge is the SUM of the three Operations queues, which
  // is the number /admin shows on its own Operations trigger. It counted pending
  // reviews alone until then, so an admin with six open claims and no reviews saw
  // no badge at all in the header and a 6 in the console.
  it('sums all three Operations queues, not reviews alone', () => {
    const fixture = render();
    TestBed.inject(AdminSummaryStore).seed({ reviews: 1, requests: 2, claims: 4 });
    isAdmin.set(true);
    fixture.detectChanges();

    const button = trigger(fixture.nativeElement as HTMLElement);
    expect(button.querySelector('span[aria-hidden="true"]')?.textContent?.trim()).toBe('7');
    expect(button.querySelector('#aec-user-menu-pending')?.textContent?.trim()).toBe(
      '7 items awaiting action',
    );
  });

  it('leaves the re-index queue out of the header badge', () => {
    const fixture = render();
    TestBed.inject(AdminSummaryStore).seed({ reviews: 1, reindex: 40 });
    isAdmin.set(true);
    fixture.detectChanges();

    const button = trigger(fixture.nativeElement as HTMLElement);
    expect(button.querySelector('span[aria-hidden="true"]')?.textContent?.trim()).toBe('1');
  });

  it('shows no header badge when only the re-index queue has rows', () => {
    const fixture = render();
    TestBed.inject(AdminSummaryStore).seed({ reviews: 0, reindex: 40 });
    isAdmin.set(true);
    fixture.detectChanges();

    const button = trigger(fixture.nativeElement as HTMLElement);
    expect(button.querySelector('span[aria-hidden="true"]')).toBeNull();
  });

  it('badges an admin whose only backlog is claims', () => {
    const fixture = render();
    TestBed.inject(AdminSummaryStore).seed({ reviews: 0, requests: 0, claims: 3 });
    isAdmin.set(true);
    fixture.detectChanges();

    expect(
      trigger(fixture.nativeElement as HTMLElement)
        .querySelector('span[aria-hidden="true"]')
        ?.textContent?.trim(),
    ).toBe('3');
  });

  it('caps the badge at 9+ so it cannot grow unbounded', () => {
    const fixture = render();
    seed(42);
    isAdmin.set(true);
    fixture.detectChanges();

    const button = trigger(fixture.nativeElement as HTMLElement);
    expect(button.querySelector('span[aria-hidden="true"]')?.textContent?.trim()).toBe('9+');
    // The exact count still reaches a screen reader.
    expect(button.querySelector('#aec-user-menu-pending')?.textContent?.trim()).toBe(
      '42 items awaiting action',
    );
  });

  it('shows no badge for an admin with an empty queue', () => {
    const fixture = render();
    seed(0);
    isAdmin.set(true);
    fixture.detectChanges();

    const button = trigger(fixture.nativeElement as HTMLElement);
    expect(button.querySelector('span[aria-hidden="true"]')).toBeNull();
    expect(button.getAttribute('aria-describedby')).toBeNull();
  });

  // ── Trigger avatar (AECI-850) ────────────────────────────────────────────

  it('keeps the neutral person glyph when the account has no profile photo', () => {
    // The majority case: only Google sign-ins carry a photo. The glyph is the
    // permanent trigger for a magic-link account, not a loading state.
    const el = render().nativeElement as HTMLElement;
    expect(el.querySelector('button img')).toBeNull();
    expect(el.querySelector('button svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('swaps the glyph for the profile photo once the session snapshot lands', () => {
    avatarUrl.set('https://lh3.googleusercontent.com/a/photo');
    const el = render().nativeElement as HTMLElement;
    const img = el.querySelector('button img')!;
    expect(img).not.toBeNull();
    expect(el.querySelector('button svg[stroke]')).toBeNull();
    // Decorative: the trigger already has its own aria-label ("Account menu"),
    // so a described photo would give the button two accessible names.
    expect(img.getAttribute('alt')).toBe('');
    // Must not tell Google which AECi page the signed-in visitor is on.
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('falls back to the glyph when the profile photo fails to load', () => {
    // `user_metadata` only refreshes at re-authentication, so a session outlives
    // the Google CDN URL it carries. With `alt=""` a browser collapses a broken
    // image to NOTHING, so without this the trigger would be an empty circle.
    avatarUrl.set('https://lh3.googleusercontent.com/a/dead');
    const fixture = render();
    const el = fixture.nativeElement as HTMLElement;
    el.querySelector('button img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();

    expect(el.querySelector('button img')).toBeNull();
    expect(el.querySelector('button svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('retries the photo when a later snapshot carries a fresh url', () => {
    // The failure is per-url, not sticky: a re-authenticated session bringing a
    // new photo must not inherit the dead one's failure.
    avatarUrl.set('https://lh3.googleusercontent.com/a/dead');
    const fixture = render();
    const el = fixture.nativeElement as HTMLElement;
    el.querySelector('button img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(el.querySelector('button img')).toBeNull();

    avatarUrl.set('https://lh3.googleusercontent.com/a/fresh');
    fixture.detectChanges();
    expect(el.querySelector('button img')?.getAttribute('src')).toBe(
      'https://lh3.googleusercontent.com/a/fresh',
    );
  });

  it('keeps its accessible name and popup semantics with a photo shown', () => {
    avatarUrl.set('https://lh3.googleusercontent.com/a/photo');
    const button = trigger(render().nativeElement as HTMLElement);
    expect(button.getAttribute('aria-label')).toBe('Account menu');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
  });

  // AECI-2501: "My stack" sits between Account and Admin portal, only while the tier's
  // switch is on (`MY_STACK_ON`, mock-up 6b). The panel mounts in a CDK overlay on
  // click, so these open it and read the overlay container.
  async function openPanel(): Promise<HTMLElement> {
    const fixture = render();
    isAdmin.set(true);
    fixture.detectChanges();
    trigger(fixture.nativeElement as HTMLElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    return document.querySelector<HTMLElement>('.cdk-overlay-container')!;
  }

  it('lists My stack between Account and Admin portal while the switch is on', async () => {
    TestBed.overrideProvider(MY_STACK_ON, { useValue: true });
    const panel = await openPanel();
    const link = panel.querySelector<HTMLAnchorElement>('[data-testid="user-menu-my-stack"]');
    expect(link?.getAttribute('href')).toBe('/account/stack');
    const names = [...panel.querySelectorAll('a')].map((a) => a.textContent!.trim());
    expect(names).toEqual(['Account', 'My stack', 'Admin portal']);
  });

  it('has no My stack link while the switch is off', async () => {
    TestBed.overrideProvider(MY_STACK_ON, { useValue: false });
    const panel = await openPanel();
    expect(panel.querySelector('a')?.textContent?.trim()).toBe('Account');
    expect(panel.querySelector('[data-testid="user-menu-my-stack"]')).toBeNull();
  });
});
