/**
 * `/claims/offer` (AECI-2428, ADR 0062): the page behind a claim invitation link.
 * Pinned here, against a stubbed API, auth and router:
 *  1. rendering asks nothing of the API: `peek` runs after render, `start` only on the
 *     button, so a scanner that fetches the HTML records nothing;
 *  2. a dead offer leaves for the company's claim page with `invitation=expired`;
 *     an unknown token says the link is not valid;
 *  3. the button records the press, then goes to sign-in and back here;
 *  4. a session on another address offers sign-out or the normal claim;
 *  5. a session on the offered address gets the claim form with the email locked.
 */
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClaimOfferPeekResponse } from '@aeci/shared';

import { AuthService } from '../auth/auth.service';
import { RequestFormBody } from '../requests/request-form-body';
import { RequestsApi } from '../requests/requests-api';
import { ClaimOfferPage } from './claim-offer';

const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
const squash = (v: string | null | undefined) => (v ?? '').replace(/\s+/g, ' ').trim();
const VENDOR = { name: 'Acme', slug: 'acme' };

/** The claim form is pinned by its own specs. Here only its inputs matter. */
@Component({ selector: 'aec-request-form-body', template: '' })
class FormBodyStub {
  readonly entity = input<string>();
  readonly kind = input<string>();
  readonly slug = input<string>();
  readonly company = input<string>();
  readonly offerToken = input<string | null>();
  readonly lockedEmail = input<string | null>();
  readonly variant = input<string>();
  readonly approved = output<void>();
}

function setup(token: string | null, peek: ClaimOfferPeekResponse, email = 'a@acme.com') {
  const api = {
    peekClaimOffer: vi.fn().mockResolvedValue(peek),
    startClaimOffer: vi.fn().mockResolvedValue({ status: 'live', vendor: VENDOR }),
  };
  const auth = {
    sessionSnapshot: vi.fn().mockResolvedValue({ email }),
    signOut: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: RequestsApi, useValue: api },
      { provide: AuthService, useValue: auth },
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: convertToParamMap(token ? { token } : {}) } },
      },
    ],
  });
  TestBed.overrideComponent(ClaimOfferPage, {
    remove: { imports: [RequestFormBody] },
    add: { imports: [FormBodyStub] },
  });
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ClaimOfferPage);
  return { fixture, api, auth, navigate };
}

const el = (f: ComponentFixture<unknown>) => f.nativeElement as HTMLElement;
const h1 = (f: ComponentFixture<unknown>) => squash(el(f).querySelector('h1')?.textContent);

async function render(f: ComponentFixture<unknown>) {
  await f.whenStable();
  await settle();
  f.detectChanges();
  await f.whenStable();
}

describe('ClaimOfferPage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('without a token, asks nothing and says to open the whole link', async () => {
    const { fixture, api } = setup(null, { status: 'live', vendor: VENDOR });
    await render(fixture);
    expect(h1(fixture)).toBe('Claim your company');
    expect(api.peekClaimOffer).not.toHaveBeenCalled();
  });

  it('peeks after render, never starts on load, and strips the token', async () => {
    const { fixture, api, navigate } = setup('tok-1', { status: 'live', vendor: VENDOR });
    await render(fixture);
    expect(api.peekClaimOffer).toHaveBeenCalledWith('tok-1');
    expect(api.startClaimOffer).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ queryParams: { token: null }, replaceUrl: true }),
    );
    expect(h1(fixture)).toBe('Claim Acme on AEC Integrations');
  });

  it('sends a dead offer to the company claim page, saying it expired', async () => {
    const { fixture, navigate } = setup('tok-1', { status: 'dead', vendor: VENDOR });
    await render(fixture);
    expect(navigate).toHaveBeenCalledWith(['/vendors', 'acme', 'claim'], {
      queryParams: { invitation: 'expired' },
      replaceUrl: true,
    });
  });

  it('says an unknown link is not valid', async () => {
    const { fixture } = setup('tok-1', { status: 'dead', vendor: null });
    await render(fixture);
    expect(h1(fixture)).toBe('This invitation link is not valid');
  });

  it('records the press, then signs in and comes back here', async () => {
    const { fixture, api, navigate } = setup('tok-1', { status: 'live', vendor: VENDOR });
    await render(fixture);
    el(fixture).querySelector<HTMLButtonElement>('button')!.click();
    await render(fixture);
    expect(api.startClaimOffer).toHaveBeenCalledWith('tok-1');
    expect(navigate).toHaveBeenCalledWith(['/auth/login'], {
      queryParams: { return: '/claims/offer?token=tok-1' },
    });
  });

  it('offers sign-out or the normal claim to another address', async () => {
    const { fixture } = setup('tok-1', {
      status: 'live',
      vendor: VENDOR,
      signed_in_match: false,
    });
    await render(fixture);
    expect(h1(fixture)).toBe('This invitation is for a different email address');
    const text = squash(el(fixture).textContent);
    expect(text).toContain('Sign out and use the invitation');
    expect(text).toContain('Claim with this address');
  });

  it('gives the offered address the claim form, its email locked', async () => {
    const { fixture } = setup('tok-1', {
      status: 'live',
      vendor: VENDOR,
      signed_in_match: true,
    });
    await render(fixture);
    expect(squash(el(fixture).textContent)).toContain('skip the email confirmation');
    const stub = fixture.debugElement.query((d) => d.componentInstance instanceof FormBodyStub)
      ?.componentInstance as FormBodyStub | undefined;
    expect(stub?.offerToken()).toBe('tok-1');
    expect(stub?.lockedEmail()).toBe('a@acme.com');
    expect(stub?.slug()).toBe('acme');
  });
});
