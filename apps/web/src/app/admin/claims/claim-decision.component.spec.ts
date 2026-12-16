/**
 * AECI-1947 — `<aec-claim-decision>`, the claim decision shared by `/admin/claims`
 * and `/admin/claims/:id`. The queue and detail specs cover each page's PATCH and
 * what follows it; this one covers the piece itself: which controls show at which
 * status, the conflict block, the two forms, the outputs, `busy`, `error`, and focus.
 */
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';

import type { AdminClaim } from '@aeci/shared';

import { ClaimDecision } from './claim-decision';

const ID = 'c1';

function makeClaim(over: Partial<AdminClaim> = {}): AdminClaim {
  return {
    id: ID,
    kind: 'claim',
    status: 'open',
    target_type: 'product',
    target_id: 't-1',
    target: { id: 't-1', name: 'Procore', slug: 'procore' },
    pair_product: null,
    record_vendor: null,
    submitter_email: 'submitter@vendor.test',
    submitter_name: 'Sam Submitter',
    submitter_role: null,
    submitter_title: null,
    company_legal_name: null,
    submitter_linkedin_url: null,
    found_via: null,
    found_via_detail: null,
    domain_match: 'match',
    body: '',
    source_url: null,
    is_duplicate: false,
    has_auth_account: null,
    linear_issue_id: null,
    linear_issue_url: null,
    created_at: '2026-06-01T00:00:00.000Z',
    resolved_at: null,
    resolved_by: null,
    duplicate_of_request_id: null,
    existing_seats: [],
    seat_emails_available: true,
    related_requests: [],
    entitlement_vendor: null,
    product_roles: null,
    is_pure_connector_vendor: false,
    owned_integrations: null,
    admin_notes: null,
    context_product: null,
    granted: false,
    routed_to_owners_at: null,
    owner_fallback_at: null,
    claimant_seat: null,
    ...over,
  };
}

@Component({
  imports: [ClaimDecision],
  template: `<p id="claim-name">Procore</p>
    <aec-claim-decision
      [claim]="claim()"
      describedBy="claim-name"
      [busy]="busy()"
      [error]="error()"
      (formOpened)="opened = opened + 1"
      (approve)="approvals = approvals + 1"
      (reject)="rejections.push($event)"
    />`,
})
class Host {
  readonly claim = signal(makeClaim());
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  opened = 0;
  approvals = 0;
  rejections: string[] = [];
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

async function setup(claim: AdminClaim = makeClaim()) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), provideRouter([])],
  });
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.claim.set(claim);
  fixture.detectChanges();
  await fixture.whenStable();
  // Attached, so focus moves can be asserted.
  document.body.appendChild(fixture.nativeElement);
  return { fixture, host: fixture.componentInstance, el: fixture.nativeElement as HTMLElement };
}

async function render(fixture: { detectChanges(): void }): Promise<void> {
  fixture.detectChanges();
  await settle();
  fixture.detectChanges();
}

function button(root: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
}

describe('ClaimDecision', () => {
  it.each(['open', 'in_review'] as const)(
    'offers Grant and Reject on an %s claim, described by the claim name',
    async (status) => {
      const { el } = await setup(makeClaim({ status }));
      const grant = button(el, 'Grant vendor account')!;
      const reject = button(el, 'Reject')!;
      expect(grant.disabled).toBe(false);
      expect(grant.getAttribute('aria-describedby')).toBe('claim-name');
      expect(reject.getAttribute('aria-describedby')).toBe('claim-name');
    },
  );

  it.each(['resolved', 'rejected'] as const)(
    'renders no controls and no flags on a %s claim',
    async (status) => {
      const { el } = await setup(
        makeClaim({
          status,
          is_pure_connector_vendor: true,
          routed_to_owners_at: '2026-06-01T00:00:00.000Z',
        }),
      );
      expect(el.querySelectorAll('aec-claim-decision button')).toHaveLength(0);
      expect(el.querySelector('[data-testid="claim-connector-flag"]')).toBeNull();
      expect(el.querySelector('[data-testid="claim-owner-routed"]')).toBeNull();
    },
  );

  it('keeps the conflict box on a decided claim, and blocks only Grant on a pending one', async () => {
    const seat = { kind: 'admin' as const };
    const decided = await setup(makeClaim({ status: 'rejected', claimant_seat: seat }));
    expect(decided.el.querySelector('[data-testid="claim-account-conflict"]')).not.toBeNull();

    const { el } = await setup(makeClaim({ claimant_seat: seat }));
    const box = el.querySelector<HTMLElement>('[data-testid="claim-account-conflict"]')!;
    const grant = button(el, 'Grant vendor account')!;
    expect(grant.disabled).toBe(true);
    expect(grant.getAttribute('aria-disabled')).toBe('true');
    expect(grant.getAttribute('aria-describedby')).toBe(`claim-name ${box.id}`);
    expect(button(el, 'Reject')!.disabled).toBe(false);
  });

  it('opens the approve confirm, focuses its sentence, and emits approve on confirm', async () => {
    const { el, fixture, host } = await setup();
    button(el, 'Grant vendor account')!.click();
    await render(fixture);
    expect(host.opened).toBe(1);
    expect(document.activeElement?.id).toBe(`claim-${ID}-approve-help`);
    // Both openers are blocked while a form is open.
    expect(button(el, 'Grant vendor account')!.disabled).toBe(true);
    expect(button(el, 'Reject')!.disabled).toBe(true);
    button(el, 'Confirm grant')!.click();
    await render(fixture);
    expect(host.approvals).toBe(1);
  });

  it('emits the trimmed reject reason, or an empty one', async () => {
    const { el, fixture, host } = await setup();
    button(el, 'Reject')!.click();
    await render(fixture);
    const field = el.querySelector<HTMLTextAreaElement>(`#claim-reason-${ID}`)!;
    expect(document.activeElement).toBe(field);
    field.value = '  Not them.  ';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button(el, 'Confirm rejection')!.click();
    field.value = '';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button(el, 'Confirm rejection')!.click();
    expect(host.rejections).toEqual(['Not them.', '']);
  });

  it('closes on Escape and returns focus to the opener', async () => {
    const { el, fixture } = await setup();
    button(el, 'Reject')!.click();
    await render(fixture);
    el.querySelector('form')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await render(fixture);
    expect(el.querySelector('form')).toBeNull();
    expect(document.activeElement?.id).toBe(`claim-${ID}-reject`);
  });

  it('while busy: shows the busy label, and neither confirms nor cancels', async () => {
    const { el, fixture, host } = await setup();
    button(el, 'Grant vendor account')!.click();
    await render(fixture);
    host.busy.set(true);
    await render(fixture);
    expect(button(el, 'Granting…')?.disabled).toBe(true);
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    el.querySelector('form')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await render(fixture);
    expect(host.approvals).toBe(0);
    expect(el.querySelector('form')).not.toBeNull();
  });

  it("renders the parent's failure as an alert with the id the parent focuses", async () => {
    const { el, fixture, host } = await setup();
    host.error.set('Something went wrong. Please try again.');
    await render(fixture);
    const alert = el.querySelector(`#claim-${ID}-failed`);
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('Something went wrong');
  });

  it('adds no live region: each page keeps exactly one', async () => {
    const { el } = await setup();
    expect(el.querySelector('[role="status"], [aria-live]')).toBeNull();
  });
});
