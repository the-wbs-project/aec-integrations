/**
 * The sign-in dialog (AECI-2477, mock-up 1b) and its trigger.
 *
 * Pins:
 *  - it opens on its title, named by it, with the prompt's own title;
 *  - its Terms line is `SIGN_IN_TERMS_LINE` word for word, as on `/auth/login`;
 *  - every method gets the trigger's `?return=`, narrowed to a same-origin path;
 *  - a sent link swaps in "Check your email" and focuses its heading;
 *  - Cancel closes it, and a close before any method started is a dismissal;
 *  - the trigger opens it on a plain click and leaves the link alone otherwise.
 */
import { ApplicationRef, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { SIGN_IN_TERMS_LINE } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from '../auth.service';
import { SignInDialog } from './sign-in-dialog';
import { SignInDialogTrigger, returnPathOf } from './sign-in-dialog-trigger';
import { type SignInDialogOpening, SignInDialogService } from './sign-in-dialog.service';

function mount(opts: { configured?: boolean } = {}) {
  const auth = {
    isConfigured: vi.fn(() => opts.configured ?? true),
    sendMagicLink: vi.fn(async () => undefined),
    signInWithProvider: vi.fn(async () => undefined),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '', children: [] }]),
      { provide: AuthService, useValue: auth },
    ],
  });
  return { service: TestBed.inject(SignInDialogService), auth };
}

const panel = () => document.querySelector<HTMLElement>('[data-testid="sign-in-dialog"]');
const stable = () => TestBed.inject(ApplicationRef).whenStable();
const settle = () => new Promise((resolve) => setTimeout(resolve));
const text = (el: Element | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function open(opening: Partial<SignInDialogOpening> = {}, opts = {}) {
  const ctx = mount(opts);
  ctx.service.open({ prompt: 'header', returnPath: '/products/revit', ...opening });
  const fixture = TestBed.createComponent(SignInDialog);
  fixture.detectChanges();
  await stable();
  await settle();
  fixture.detectChanges();
  return { ...ctx, fixture };
}

describe('SignInDialog', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => document.querySelector('.cdk-overlay-container')?.remove());

  it('opens on its first render, named by its title, with focus on the title', async () => {
    await open();
    const dialog = document.querySelector('[role="dialog"]')!;
    const title = panel()!.querySelector('h2')!;
    expect(text(title)).toBe('Sign in to AEC Integrations');
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(title.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(title);
  });

  it('titles itself for the prompt and names the product it returns to (mock-up 1b)', async () => {
    await open({ prompt: 'stack', product: 'Revit' });
    expect(text(panel()!.querySelector('h2'))).toBe('Sign in to save your stack');
    expect(text(panel()!.querySelector('h2')!.nextElementSibling)).toBe(
      "No password needed. Sign in with Microsoft, LinkedIn or Google, or we'll email you a link. You'll come back to Revit.",
    );
  });

  // AECI-2550: opened from "Add to my stack" the panel names the product being saved,
  // so it is private to analytics, as every My stack control is. Other prompts are not.
  it('marks the panel private to analytics only for the stack prompt', async () => {
    await open({ prompt: 'stack', product: 'Revit' });
    expect(panel()!.classList.contains('ph-no-capture')).toBe(true);
    document.querySelector('.cdk-overlay-container')?.remove();
    TestBed.resetTestingModule();
    await open({ prompt: 'review', returnPath: '/products/revit/review' });
    expect(panel()!.classList.contains('ph-no-capture')).toBe(false);
  });

  it('titles the review prompt', async () => {
    await open({ prompt: 'review', returnPath: '/products/revit/review' });
    expect(text(panel()!.querySelector('h2'))).toBe('Sign in to leave a review');
  });

  it('shows the Terms line word for word, linking both documents', async () => {
    await open();
    const line = panel()!.querySelector('[data-testid="login-terms-line"]')!;
    expect(text(line)).toBe(SIGN_IN_TERMS_LINE);
    const links = [...line.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/legal/terms', '/legal/privacy']);
  });

  it('offers the four methods in order, with its own element ids', async () => {
    await open();
    const buttons = [...panel()!.querySelectorAll('button')].map(text);
    expect(buttons).toEqual([
      'Sign in with Microsoft',
      'Sign in with LinkedIn',
      'Sign in with Google',
      'Email me a sign-in link',
      'Cancel',
    ]);
    expect(panel()!.querySelector('#sign-in-dialog-email')).not.toBeNull();
    expect(panel()!.querySelector('#login-email')).toBeNull();
  });

  it('starts a provider with the return path and marks the dialog started', async () => {
    const { auth, service } = await open({ returnPath: '/products/revit' });
    const onDismiss = vi.fn();
    // A fresh opening with a dismissal hook, on the same dialog.
    service.open({ prompt: 'stack', returnPath: '/products/revit', onDismiss });
    await stable();
    const google = [...panel()!.querySelectorAll('button')].find(
      (b) => text(b) === 'Sign in with Google',
    )!;
    google.click();
    await settle();
    expect(auth.signInWithProvider).toHaveBeenCalledWith('google', '/products/revit');
    service.close();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('narrows a hostile return path before it reaches the service', async () => {
    const { auth } = await open({ returnPath: '//evil.example' });
    const ms = [...panel()!.querySelectorAll('button')].find(
      (b) => text(b) === 'Sign in with Microsoft',
    )!;
    ms.click();
    await settle();
    expect(auth.signInWithProvider).toHaveBeenCalledWith('azure', '/');
  });

  it('sends the magic link, then shows "Check your email" focused on its heading', async () => {
    const { auth, fixture } = await open({ returnPath: '/products/revit' });
    const input = panel()!.querySelector<HTMLInputElement>('#sign-in-dialog-email')!;
    input.value = 'a@b.co';
    input.dispatchEvent(new Event('input'));
    panel()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    fixture.detectChanges();
    await stable();
    await settle();
    expect(auth.sendMagicLink).toHaveBeenCalledWith('a@b.co', '/products/revit');
    const heading = panel()!.querySelector('h2')!;
    expect(text(heading)).toBe('Check your email');
    expect(document.activeElement).toBe(heading);
    expect(text(panel())).toContain('We sent a sign-in link to a@b.co.');
  });

  it('says sign-in is unavailable and disables the methods when unconfigured', async () => {
    await open({}, { configured: false });
    expect(text(panel()!.querySelector('[role="status"]'))).toBe(
      'Sign-in is temporarily unavailable. Please try again later.',
    );
    const google = [...panel()!.querySelectorAll('button')].find(
      (b) => text(b) === 'Sign in with Google',
    )!;
    expect(google.disabled).toBe(true);
  });

  it('closes from Cancel, and a close with no method started is a dismissal', async () => {
    const { service } = await open();
    const onDismiss = vi.fn();
    service.open({ prompt: 'stack', returnPath: '/products/revit', onDismiss });
    await stable();
    const cancel = [...panel()!.querySelectorAll('button')].find((b) => text(b) === 'Cancel')!;
    cancel.click();
    for (let i = 0; i < 40 && service.isOpen(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await stable();
    }
    expect(service.isOpen()).toBe(false);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("returns focus to the opening's returnFocus when the trigger is gone (the mobile menu)", async () => {
    const toggle = document.createElement('button');
    document.body.appendChild(toggle);
    const { service } = await open({ returnFocus: toggle });
    panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    for (let i = 0; i < 40 && document.activeElement !== toggle; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await stable();
    }
    expect(service.isOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
    toggle.remove();
  });

  it('closes when a link inside it navigates (the Terms line)', async () => {
    const { service } = await open();
    await TestBed.inject(Router).navigateByUrl('/');
    for (let i = 0; i < 40 && service.isOpen(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await stable();
    }
    expect(service.isOpen()).toBe(false);
  });
});

@Component({
  imports: [SignInDialogTrigger],
  template: `<a
    [attr.href]="href()"
    aecSignInDialogTrigger="stack"
    signInProduct="Revit"
    (signInOpened)="opened = opened + 1"
    >Add to my stack</a
  >`,
})
class TriggerHost {
  readonly href = signal('/auth/login?return=%2Fproducts%2Frevit');
  opened = 0;
}

describe('SignInDialogTrigger', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function render(hosted: boolean) {
    const { service } = mount();
    if (hosted) service.attachHost();
    const fixture = TestBed.createComponent(TriggerHost);
    fixture.detectChanges();
    const link = (fixture.nativeElement as HTMLElement).querySelector('a')!;
    return { service, fixture, link };
  }

  it('keeps the plain /auth/login href as the no-JS target, and marks itself', () => {
    const { link } = render(true);
    expect(link.getAttribute('href')).toBe('/auth/login?return=%2Fproducts%2Frevit');
    expect(link.hasAttribute('data-sign-in-dialog-trigger')).toBe(true);
  });

  it("opens the dialog on a plain click with the link's own return path", () => {
    const { service, link, fixture } = render(true);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(service.opening()).toMatchObject({
      prompt: 'stack',
      returnPath: '/products/revit',
      product: 'Revit',
    });
    expect(fixture.componentInstance.opened).toBe(1);
  });

  it('leaves the link alone with no host, or on a new-tab click', () => {
    for (const [hosted, init] of [
      [false, {}],
      [true, { ctrlKey: true }],
      [true, { metaKey: true }],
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

describe('returnPathOf', () => {
  const a = (href: string) => {
    const el = document.createElement('a');
    el.setAttribute('href', href);
    return el;
  };

  it('reads the return param, and falls back to / when absent or hostile', () => {
    expect(returnPathOf(a('/auth/login?return=%2Fproducts%2Frevit%3Ftab%3D2'))).toBe(
      '/products/revit?tab=2',
    );
    expect(returnPathOf(a('/auth/login'))).toBe('/');
    expect(returnPathOf(a('/auth/login?return=%2F%2Fevil.example'))).toBe('/');
  });
});
