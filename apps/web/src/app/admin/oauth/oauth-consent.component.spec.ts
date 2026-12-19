/**
 * `AdminOAuthConsent` on `/admin/oauth/consent` (AECI-2574, ADR 0064).
 *
 * What these tests hold in place:
 *
 *  1. The page shows the client's self-chosen name and where the sign-in goes, and warns
 *     when that is a program on this computer.
 *  2. Approve and Deny send the decision with the handle, then send the browser to the
 *     URL the API returned.
 *  3. An expired or foreign handle (`OAUTH_CONSENT_INVALID`) shows the start-again state,
 *     and a missing handle never calls the API.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';

import type { AdminOAuthConsentDecision, AdminOAuthConsentView } from '@aeci/shared';

import { AdminOAuthApi } from './admin-oauth-api';
import { AdminOAuthConsent, OAUTH_CONSENT_NAVIGATE } from './oauth-consent';

const VIEW: AdminOAuthConsentView = {
  client_name: 'Claude',
  client_uri: null,
  redirect_host: 'claude.ai',
  redirect_is_loopback: false,
};

const invalid = () =>
  new HttpErrorResponse({
    status: 400,
    error: { error: { code: 'OAUTH_CONSENT_INVALID', message: 'expired' } },
  });

const settle = () => new Promise((r) => setTimeout(r));

async function setup(
  opts: { handle?: string | null; view?: AdminOAuthConsentView; viewError?: unknown } = {},
) {
  const api = {
    view: vi.fn(async () => {
      if (opts.viewError) throw opts.viewError;
      return opts.view ?? VIEW;
    }),
    decide: vi.fn(async (body: AdminOAuthConsentDecision) => ({
      redirect_to: `https://claude.ai/callback?${body.decision}=1`,
    })),
  };
  const navigate = vi.fn();
  const handle = opts.handle === undefined ? 'h-1' : opts.handle;
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: AdminOAuthApi, useValue: api },
      { provide: OAUTH_CONSENT_NAVIGATE, useValue: navigate },
      {
        provide: ActivatedRoute,
        useValue: {
          snapshot: { paramMap: convertToParamMap(handle === null ? {} : { handle }) },
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(AdminOAuthConsent);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const rerender = async () => {
    await settle();
    fixture.detectChanges();
    await fixture.whenStable();
  };
  return { api, navigate, el, rerender };
}

describe('AdminOAuthConsent', () => {
  it('shows the client name and where the sign-in goes', async () => {
    const { el, api } = await setup();
    expect(api.view).toHaveBeenCalledWith('h-1');
    const panel = el.querySelector('[data-testid="admin-oauth-consent-panel"]')!;
    expect(panel.textContent).toContain('Claude');
    expect(panel.textContent).toContain('claude.ai');
    expect(panel.textContent).not.toContain('a program on this computer');
  });

  it('warns when the sign-in goes to a program on this computer', async () => {
    const { el } = await setup({
      view: { ...VIEW, redirect_host: 'localhost', redirect_is_loopback: true },
    });
    expect(el.textContent).toContain('a program on this computer');
  });

  it.each(['approve', 'deny'] as const)('sends %s with the handle, then navigates', async (d) => {
    const { el, api, navigate, rerender } = await setup();
    el.querySelector<HTMLButtonElement>(`[data-testid="admin-oauth-consent-${d}"]`)!.click();
    await rerender();
    expect(api.decide).toHaveBeenCalledWith({ handle: 'h-1', decision: d });
    expect(navigate).toHaveBeenCalledWith(`https://claude.ai/callback?${d}=1`);
  });

  it('shows the start-again state for an expired handle', async () => {
    const { el } = await setup({ viewError: invalid() });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('has expired');
  });

  it('never calls the API without a handle', async () => {
    const { el, api } = await setup({ handle: null });
    expect(api.view).not.toHaveBeenCalled();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('has expired');
  });

  it('offers a retry when the load fails for another reason', async () => {
    const { el } = await setup({ viewError: new HttpErrorResponse({ status: 500 }) });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('could not load');
  });
});
