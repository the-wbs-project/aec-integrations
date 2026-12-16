/**
 * AECI-1372 (E4.3): the Billing tab body. Flags, the ban banner, the dash cells for
 * absent Stripe fields, the empty states, and the E4.2 row-actions seam, with the
 * AECI-1371 `LicenseRowActions` mounted in it.
 */
import { Component, TemplateRef, provideZonelessChangeDetection, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';

import {
  AGREEMENT_CHECKBOX_LABELS,
  type AdminAgreementAcceptance,
  type AdminBillingLicense,
  type AdminVendorBillingResponse,
} from '@aeci/shared';

import {
  BillingLicensesTable,
  licenseGrantStatusKey,
  licenseReleaseStatusKey,
  toBillingLicenseRow,
  type BillingLicenseRowContext,
} from './billing-licenses-table';
import { AdminLicensesApi } from './admin-licenses-api';
import { LicenseRowActions } from './license-row-actions';

function makeLicense(over: Partial<AdminBillingLicense> = {}): AdminBillingLicense {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    source: 'invoice',
    starts_at: '2026-10-01T00:00:00.000Z',
    ends_at: '2027-09-30',
    ended_at: null,
    end_reason: null,
    live: true,
    reference: 'PO-77',
    assigned_product: { id: 'p1', slug: 'revit', name: 'Revit' },
    assigned_at: '2026-10-02T00:00:00.000Z',
    release_at_renewal: false,
    cancel_at_term_end: false,
    cancel_reason: null,
    stripe_subscription_id: null,
    terms_version: null,
    granted_by: 'admin-1',
    created_at: '2026-10-01T00:00:00.000Z',
    ...over,
  };
}

function makeBilling(over: Partial<AdminVendorBillingResponse> = {}): AdminVendorBillingResponse {
  return {
    vendor_id: 'v1',
    legal_name: null,
    billing_account: {
      id: 'ba1',
      name: 'Autodesk, Inc.',
      billing_email: null,
      stripe_customer_id: null,
      stripe_dashboard_url: null,
      created_at: '2026-10-01T00:00:00.000Z',
      owner_seats: [
        { user_id: 'u1', display_name: 'Ada', email: 'ada@autodesk.com', banned: false },
        { user_id: 'u2', display_name: null, email: 'bob@autodesk.com', banned: true },
      ],
      seat_emails_available: true,
    },
    licenses: [makeLicense()],
    licenses_truncated: false,
    acceptances: [],
    acceptances_truncated: false,
    release_requests: [],
    grants: [],
    grants_truncated: false,
    policy_versions: [],
    ...over,
  };
}

function mount(
  billing: AdminVendorBillingResponse | null,
  state: Partial<{ loading: boolean; failed: boolean }> = {},
) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), provideRouter([])],
  });
  const fixture = TestBed.createComponent(BillingLicensesTable);
  fixture.componentRef.setInput('billing', billing);
  fixture.componentRef.setInput('loading', state.loading ?? false);
  fixture.componentRef.setInput('failed', state.failed ?? false);
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

describe('BillingLicensesTable', () => {
  it('renders the account with a dash for each absent Stripe field', () => {
    const { el } = mount(makeBilling());
    const account = el.querySelector('section[aria-labelledby="admin-vendor-billing-account"]')!;
    expect(account.textContent).toContain('Autodesk, Inc.');
    // The visible dash is hidden from AT; the words are what a screen reader hears.
    expect(account.textContent).toContain('No billing email set');
    expect(account.textContent).toContain('No Stripe customer');
    // AECI-1625: the legal name row's fallback, when no control is projected.
    expect(account.textContent).toContain('No legal name set');
    expect(account.querySelectorAll('[aria-hidden="true"]').length).toBe(3);
    expect(account.textContent).toContain('Ada');
    // No display name: the seat reads by its email (AECI-1277), and the ban shows.
    expect(account.textContent).toContain('bob@autodesk.com');
    expect(account.textContent).toContain('Banned');
  });

  it('links the Stripe customer to the Dashboard page the API names, in a new tab (AECI-1951)', () => {
    const base = makeBilling();
    const { el } = mount(
      makeBilling({
        billing_account: {
          ...base.billing_account!,
          stripe_customer_id: 'cus_ABC',
          stripe_dashboard_url: 'https://dashboard.stripe.com/acct_1X/test/customers/cus_ABC',
        },
      }),
    );
    const link = el.querySelector<HTMLAnchorElement>('[data-testid="billing-stripe-link"]')!;
    expect(link.getAttribute('href')).toBe(
      'https://dashboard.stripe.com/acct_1X/test/customers/cus_ABC',
    );
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.textContent).toContain('cus_ABC');
    // The new-tab cue is part of the link's name.
    expect(link.querySelector('aec-new-tab-icon')).not.toBeNull();
  });

  it('shows the Stripe customer as text when the API names no Dashboard page', () => {
    const base = makeBilling();
    const { el } = mount(
      makeBilling({
        billing_account: { ...base.billing_account!, stripe_customer_id: 'cus_ABC' },
      }),
    );
    expect(el.querySelector('[data-testid="billing-stripe-link"]')).toBeNull();
    expect(el.textContent).toContain('cus_ABC');
  });

  it('renders the stored legal name in its own row (AECI-1625)', () => {
    const { el } = mount(makeBilling({ legal_name: 'Autodesk, Inc. (Delaware)' }));
    const account = el.querySelector('section[aria-labelledby="admin-vendor-billing-account"]')!;
    expect(account.textContent).toContain('Legal name');
    expect(account.textContent).toContain('Autodesk, Inc. (Delaware)');
    expect(account.textContent).not.toContain('No legal name set');
  });

  it('renders the license row with a dash for no Stripe subscription', () => {
    const { el } = mount(makeBilling());
    const row = el.querySelector('[data-testid="billing-license-row"]')!;
    expect(row.textContent).toContain('Revit');
    expect(row.textContent).toContain('Invoice or PO');
    expect(row.textContent).toContain('PO-77');
    expect(row.textContent).toContain('Live');
    expect(row.textContent).toContain('No Stripe plan');
    expect(row.textContent).toContain('No terms version');
    // A table per AECI-694: captioned, header cells scoped.
    const table = row.closest('table')!;
    expect(table.querySelector('caption')?.textContent?.trim()).toBeTruthy();
    for (const th of table.querySelectorAll('thead th'))
      expect(th.getAttribute('scope')).toBe('col');
  });

  it('renders "Monthly, renews" only on a Stripe license with no end', () => {
    const { el } = mount(
      makeBilling({
        licenses: [
          makeLicense({ id: 'l-stripe', source: 'stripe', reference: null, ends_at: null }),
          makeLicense({ id: 'l-comp', source: 'complimentary', ends_at: null }),
        ],
      }),
    );
    const rows = el.querySelectorAll('[data-testid="billing-license-row"]');
    expect(rows[0]!.textContent).toContain('Monthly, renews');
    expect(rows[1]!.textContent).toContain('Complimentary');
    expect(rows[1]!.textContent).toContain('No end date');
    expect(rows[1]!.textContent).not.toContain('Monthly');
  });

  it('flags a live license that cancels at term end, and raises the banner', () => {
    const { el } = mount(
      makeBilling({
        licenses: [
          makeLicense({ cancel_at_term_end: true, cancel_reason: 'vendor-banned' }),
          makeLicense({ id: 'l2', assigned_product: null }),
        ],
      }),
    );
    const flags = el.querySelectorAll('[data-testid="billing-license-cancel"]');
    expect(flags).toHaveLength(1);
    expect(flags[0].textContent?.trim()).toBe('Cancels at term end: vendor banned');
    const banner = el.querySelector('[data-testid="billing-cancel-banner"]');
    expect(banner?.textContent).toContain('1 live subscription cancels at term end');
    expect(banner?.textContent).toContain('vendor banned');
    expect(el.textContent).toContain('Unassigned');
    expect(el.querySelector('[data-testid="billing-cancel-open-ended"]')).toBeNull();
  });

  it('tells the operator to revoke a flagged license that has no end date', () => {
    const { el } = mount(
      makeBilling({
        licenses: [
          makeLicense({
            source: 'complimentary',
            ends_at: null,
            cancel_at_term_end: true,
            cancel_reason: 'vendor-banned',
          }),
        ],
      }),
    );
    const note = el.querySelector('[data-testid="billing-cancel-open-ended"]')?.textContent ?? '';
    expect(note).toContain('1 flagged subscription has no end date');
    expect(note).toContain('Revoke it from its row.');
  });

  it('raises no banner when only an ended license carries the flag', () => {
    const { el } = mount(
      makeBilling({
        licenses: [
          makeLicense({
            live: false,
            ended_at: '2026-10-10T00:00:00.000Z',
            end_reason: 'lapsed',
            cancel_at_term_end: true,
            cancel_reason: 'vendor-banned',
          }),
        ],
      }),
    );
    expect(el.querySelector('[data-testid="billing-cancel-banner"]')).toBeNull();
    expect(el.querySelector('[data-testid="billing-license-cancel"]')).toBeNull();
    expect(el.textContent).toContain('Ended Oct 10, 2026, lapsed');
  });

  it('says the vendor has no billing account yet, how one is created, and lists no licenses', () => {
    const { el } = mount(makeBilling({ billing_account: null, licenses: [] }));
    const note = el.querySelector('[data-testid="billing-no-account"]')?.textContent ?? '';
    expect(note).toContain('This vendor has no billing account yet.');
    expect(note).toContain('when a claim is approved or a seat is');
    expect(note).not.toContain('bug');
    expect(note).not.toContain('Report it to the team');
    expect(el.querySelector('section[aria-labelledby="admin-vendor-billing-licenses"]')).toBeNull();
  });

  it('renders the empty states for licenses, acceptances and requests', () => {
    const { el } = mount(makeBilling({ licenses: [] }));
    expect(el.textContent).toContain('No subscriptions on this account.');
    expect(el.textContent).toContain('No acceptances on record.');
    expect(el.textContent).toContain('No early-unassign requests.');
    expect(el.textContent).toContain('No grants on record.');
  });

  it('shows a grant acceptance with its source, method and grant (AECI-1615)', () => {
    const { el } = mount(
      makeBilling({
        acceptances: [
          {
            id: 'a2',
            document: 'managed_plan',
            version: '1.1',
            source: 'grant',
            email: 'ada@autodesk.com',
            profile_id: null,
            billing_account_id: 'ba1',
            vendor_request_id: null,
            stripe_checkout_session_id: null,
            accepted_at: '2026-11-10T00:00:00.000Z',
            signer_name: 'Ada Lane',
            signer_title: 'CEO',
            company_legal_name: 'Autodesk, Inc.',
            method: 'signed_deal',
            license_grant_id: 'grant-123',
            grant_ends_at: '2027-06-30T00:00:00.000Z',
            text_sha256: 'abc',
            seat_role: null,
            deal_reference: 'DocuSign 4F2A',
            deal_signed_at: '2026-11-08T00:00:00.000Z',
            checkbox_label_sha256: null,
            checkbox_default_unticked: null,
            checkbox_label: null,
            listing_accuracy_version: null,
            review_guidelines_version: null,
            plans_page_version: null,
            plans_page_sha256: null,
            vendor_id: 'v1',
            ip: null,
            user_agent: null,
            evidence_removed_at: null,
            created_at: '2026-11-10T00:00:00.000Z',
          },
        ],
      }),
    );
    const section = el.querySelector(
      'section[aria-labelledby="admin-vendor-billing-acceptances"]',
    )!;
    const headers = [...section.querySelectorAll('thead th')].map((th) => th.textContent?.trim());
    expect(headers).toContain('Method');
    expect(headers).toContain('Grant');
    expect(section.textContent).toContain('Grant');
    const method = section.querySelector('[data-testid="acceptance-method"]')!;
    expect(method.textContent).toContain('Signed deal');
    expect(method.textContent).toContain('DocuSign 4F2A');
    const grant = section.querySelector('[data-testid="acceptance-grant"]')!;
    expect(grant.textContent).toContain('grant-123');
    expect(grant.textContent).toContain('Ends');
  });

  it('renders early-unassign requests with the product, and points open ones at the queue (AECI-1373)', () => {
    const request = {
      id: '00000000-0000-4000-8000-000000000301',
      status: 'open' as const,
      license_id: 'l1',
      vendor_id: 'v1',
      vendor: null,
      billing_account_id: 'ba1',
      product_id: 'p1',
      product: { id: '00000000-0000-4000-8000-000000000101', slug: 'revit', name: 'Revit' },
      requested_by: 'u1',
      reason: 'We retired Revit.',
      created_at: '2026-10-05T00:00:00.000Z',
      decided_by: null,
      decided_at: null,
      decision_note: null,
      license: null,
    };
    const { el } = mount(
      makeBilling({
        release_requests: [
          request,
          {
            ...request,
            id: '00000000-0000-4000-8000-000000000302',
            status: 'declined',
            product: null,
            decided_by: 'admin-1',
            decided_at: '2026-10-06T00:00:00.000Z',
            decision_note: 'Not before renewal.',
          },
        ],
      }),
    );
    const section = el.querySelector('section[aria-labelledby="admin-vendor-billing-releases"]')!;
    const rows = section.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('Revit');
    expect(rows[0]!.textContent).toContain('We retired Revit.');
    expect(rows[0]!.textContent).toContain('Open');
    expect(rows[1]!.textContent).toContain('No longer on record');
    expect(rows[1]!.textContent).toContain('Not before renewal.');
    const note = section.querySelector('[data-testid="billing-release-open-note"]');
    expect(note?.querySelector('a')?.getAttribute('href')).toBe('/admin/requests');
  });

  it('shows no queue pointer when every request is decided', () => {
    const { el } = mount(
      makeBilling({
        release_requests: [
          {
            id: '00000000-0000-4000-8000-000000000303',
            status: 'approved',
            license_id: 'l1',
            vendor_id: 'v1',
            vendor: null,
            billing_account_id: 'ba1',
            product_id: null,
            product: null,
            requested_by: null,
            reason: 'Done.',
            created_at: '2026-10-05T00:00:00.000Z',
            decided_by: 'admin-1',
            decided_at: '2026-10-06T00:00:00.000Z',
            decision_note: null,
            license: null,
          },
        ],
      }),
    );
    expect(el.querySelector('[data-testid="billing-release-open-note"]')).toBeNull();
  });

  it('renders acceptances with a dash for an unrecorded IP', () => {
    const { el } = mount(
      makeBilling({
        acceptances: [
          {
            id: 'a1',
            document: 'managed_plan',
            version: '1.0',
            source: 'checkout',
            email: 'ada@autodesk.com',
            profile_id: null,
            billing_account_id: 'ba1',
            vendor_request_id: null,
            stripe_checkout_session_id: 'cs_1',
            accepted_at: '2026-10-03T00:00:00.000Z',
            signer_name: 'Ada Lane',
            signer_title: 'VP Product',
            company_legal_name: 'Autodesk, Inc.',
            method: null,
            license_grant_id: null,
            grant_ends_at: null,
            text_sha256: null,
            seat_role: null,
            deal_reference: null,
            deal_signed_at: null,
            checkbox_label_sha256: null,
            checkbox_default_unticked: null,
            checkbox_label: null,
            listing_accuracy_version: null,
            review_guidelines_version: null,
            plans_page_version: null,
            plans_page_sha256: null,
            vendor_id: 'v1',
            ip: null,
            user_agent: null,
            evidence_removed_at: null,
            created_at: '2026-10-03T00:00:00.000Z',
          },
        ],
      }),
    );
    const section = el.querySelector(
      'section[aria-labelledby="admin-vendor-billing-acceptances"]',
    )!;
    expect(section.textContent).toContain('Managed Plan Agreement');
    expect(section.textContent).toContain('Stripe checkout');
    // AECI-1617: the signer column.
    const signer = section.querySelector('[data-testid="acceptance-signer"]')!;
    expect(signer.textContent).toContain('Ada Lane');
    expect(signer.textContent).toContain('VP Product');
    expect(signer.textContent).toContain('Autodesk, Inc.');
    expect(section.textContent).toContain('Not recorded');
  });

  it('says the IP address was removed after 90 days, not that it was never recorded (AECI-1636)', () => {
    const base = {
      document: 'vendor_terms' as const,
      version: '1.0',
      source: 'claim' as const,
      email: 'ada@autodesk.com',
      profile_id: null,
      billing_account_id: 'ba1',
      vendor_request_id: null,
      stripe_checkout_session_id: null,
      accepted_at: '2026-06-03T00:00:00.000Z',
      signer_name: null,
      signer_title: null,
      company_legal_name: null,
      method: null,
      license_grant_id: null,
      grant_ends_at: null,
      text_sha256: null,
      seat_role: null,
      deal_reference: null,
      deal_signed_at: null,
      checkbox_label_sha256: null,
      checkbox_default_unticked: null,
      checkbox_label: null,
      listing_accuracy_version: null,
      review_guidelines_version: null,
      plans_page_version: null,
      plans_page_sha256: null,
      vendor_id: 'v1',
      ip: null,
      user_agent: null,
      created_at: '2026-06-03T00:00:00.000Z',
    };
    const { el } = mount(
      makeBilling({
        acceptances: [
          { ...base, id: 'a-removed', evidence_removed_at: '2026-09-02T17:00:00.000Z' },
          { ...base, id: 'a-kept', ip: '203.0.113.7', evidence_removed_at: null },
        ],
      }),
    );
    const rows = [
      ...el.querySelectorAll(
        'section[aria-labelledby="admin-vendor-billing-acceptances"] tbody tr',
      ),
    ];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('[data-testid="acceptance-ip-removed"]')?.textContent).toContain(
      'Removed after 90 days',
    );
    // The IP cell is the row's last. The signer cell has its own "Not recorded".
    const ipCell = (row: Element) => row.querySelector('td:last-child')?.textContent ?? '';
    expect(ipCell(rows[0])).not.toContain('Not recorded');
    expect(rows[1].textContent).toContain('203.0.113.7');
    expect(rows[1].querySelector('[data-testid="acceptance-ip-removed"]')).toBeNull();
  });

  // AECI-1619 (ruling 16, counsel Q14): the evidence each acceptance carries.
  it("shows a claim's policy versions, a checkout's Plans page link and each stored label", () => {
    const base: AdminAgreementAcceptance = {
      id: 'x',
      document: 'vendor_terms',
      version: '1.2',
      source: 'claim',
      email: 'ada@autodesk.com',
      profile_id: null,
      billing_account_id: 'ba1',
      vendor_request_id: null,
      stripe_checkout_session_id: null,
      accepted_at: '2026-11-03T00:00:00.000Z',
      signer_name: null,
      signer_title: null,
      company_legal_name: null,
      method: null,
      license_grant_id: null,
      grant_ends_at: null,
      text_sha256: null,
      seat_role: null,
      deal_reference: null,
      deal_signed_at: null,
      checkbox_label_sha256: null,
      checkbox_default_unticked: null,
      checkbox_label: null,
      listing_accuracy_version: null,
      review_guidelines_version: null,
      plans_page_version: null,
      plans_page_sha256: null,
      vendor_id: 'v1',
      ip: null,
      user_agent: null,
      evidence_removed_at: null,
      created_at: '2026-11-03T00:00:00.000Z',
    };
    const { el } = mount(
      makeBilling({
        acceptances: [
          {
            ...base,
            id: 'claim',
            checkbox_label: AGREEMENT_CHECKBOX_LABELS.vendor_terms.text,
            listing_accuracy_version: '1.0',
            review_guidelines_version: '1.0',
          },
          {
            ...base,
            id: 'checkout',
            document: 'managed_plan',
            version: '1.1',
            source: 'checkout',
            checkbox_label: AGREEMENT_CHECKBOX_LABELS.managed_plan.text,
            plans_page_version: '1.0',
            plans_page_sha256: 'abc',
          },
          { ...base, id: 'legacy', listing_accuracy_version: '1.0' },
          { ...base, id: 'unknown-plans', source: 'grant', plans_page_version: '0.9' },
        ],
      }),
    );
    const section = el.querySelector(
      'section[aria-labelledby="admin-vendor-billing-acceptances"]',
    )!;
    const headers = [...section.querySelectorAll('thead th')].map((th) => th.textContent?.trim());
    expect(headers[2]).toBe('Checkbox label');
    const [claim, checkout, legacy, unknown] = [...section.querySelectorAll('tbody tr')];

    expect(claim.querySelector('[data-testid="acceptance-policies"]')?.textContent?.trim()).toBe(
      'Policies: Listing Accuracy Policy 1.0, Review Guidelines 1.0',
    );
    expect(claim.querySelector('[data-testid="acceptance-plans-page"]')).toBeNull();
    expect(claim.querySelector('[data-testid="acceptance-label"]')?.textContent?.trim()).toBe(
      AGREEMENT_CHECKBOX_LABELS.vendor_terms.text,
    );

    const plans = checkout.querySelector('a[data-testid="acceptance-plans-page"]');
    expect(plans?.textContent?.trim()).toBe('Plans page 1.0');
    expect(plans?.getAttribute('href')).toBe('/docs/vendors/plans/v1.0');
    expect(checkout.querySelector('[data-testid="acceptance-policies"]')).toBeNull();
    expect(checkout.querySelector('[data-testid="acceptance-label"]')?.textContent?.trim()).toBe(
      AGREEMENT_CHECKBOX_LABELS.managed_plan.text,
    );

    // Only one policy recorded, and no label: nothing is shown but "Not recorded".
    expect(legacy.querySelector('[data-testid="acceptance-policies"]')).toBeNull();
    expect(legacy.querySelector('[data-testid="acceptance-label"]')?.textContent).toContain(
      'Not recorded',
    );
    // A version this build has no snapshot for is named, not linked.
    const unlinked = unknown.querySelector('[data-testid="acceptance-plans-page"]')!;
    expect(unlinked.tagName).toBe('SPAN');
    expect(unlinked.textContent?.trim()).toBe('Plans page 0.9');
  });

  it('shows the loading and failed states', () => {
    expect(mount(null, { loading: true }).el.textContent).toContain('Loading this vendor');
    expect(mount(null, { failed: true }).el.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('has no Actions column until a row-actions template is supplied (the E4.2 seam)', () => {
    const { el } = mount(makeBilling());
    expect(el.textContent).not.toContain('Actions');
  });

  it('renders the row-actions template once per license with the row model', () => {
    @Component({
      imports: [BillingLicensesTable],
      template: `
        <ng-template #actions let-row>
          <button type="button" class="row-action">Act on {{ row.license.id }}</button>
        </ng-template>
        <aec-billing-licenses-table
          [billing]="billing"
          [loading]="false"
          [failed]="false"
          [rowActions]="actions"
        />
      `,
    })
    class Host {
      billing = makeBilling();
      readonly actions = viewChild<TemplateRef<BillingLicenseRowContext>>('actions');
    }
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Actions');
    const buttons = [...el.querySelectorAll('button.row-action')];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      'Act on 00000000-0000-4000-8000-000000000001',
    ]);
  });

  it('with the E4.2 row actions (AECI-1371): live rows act, Stripe revokes only, ended rows offer nothing', () => {
    @Component({
      imports: [BillingLicensesTable, LicenseRowActions],
      template: `
        <ng-template #actions let-row>
          <aec-license-row-actions [row]="row" [idPrefix]="'l-' + row.license.id" />
        </ng-template>
        <aec-billing-licenses-table
          [billing]="billing"
          [loading]="false"
          [failed]="false"
          [rowActions]="actions"
        />
      `,
    })
    class Host {
      billing = makeBilling({
        licenses: [
          makeLicense({ id: 'live-invoice' }),
          makeLicense({ id: 'live-stripe', source: 'stripe', reference: null }),
          makeLicense({
            id: 'ended',
            live: false,
            ended_at: '2026-10-10T00:00:00.000Z',
            end_reason: 'revoked',
          }),
        ],
      });
      readonly actions = viewChild<TemplateRef<BillingLicenseRowContext>>('actions');
    }
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AdminLicensesApi, useValue: { updateLicense: vi.fn() } },
      ],
    });
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const rows = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="billing-license-row"]',
      ),
    ];
    const labels = rows.map((r) =>
      [...r.querySelectorAll('aec-license-row-actions button')].map((b) => b.textContent?.trim()),
    );
    expect(labels).toEqual([['Extend', 'Change reference', 'Revoke'], ['Revoke'], []]);
    expect(rows[2]!.textContent).toContain('Ended Oct 10, 2026, revoked by AEC Integrations');
    expect(rows[2]!.textContent).toContain('No actions on an ended subscription');
  });
});

// AECI-1969 (counsel Q68, ruling 54): which policy version the company is on.
describe('BillingLicensesTable: policy versions', () => {
  const base = {
    notice_delivered_at: null,
    missed_versions: [],
    upcoming: null,
  };

  it('says nothing when the API sends no policy record', () => {
    const { el } = mount(makeBilling());
    expect(el.querySelector('[data-testid="billing-policy-version"]')).toBeNull();
  });

  it('names the version, why the company is on it, a missed version and the next one', () => {
    const { el } = mount(
      makeBilling({
        policy_versions: [
          {
            ...base,
            policy: 'listing_accuracy',
            version: '1.1',
            basis: 'notice',
            since: '2027-01-15T12:00:00.000Z',
            notice_delivered_at: '2026-12-02T09:00:00.000Z',
          },
          {
            ...base,
            policy: 'review_guidelines',
            version: '1.0',
            basis: 'acceptance',
            since: '2026-11-20T00:00:00.000Z',
            missed_versions: ['1.1'],
            upcoming: {
              version: '1.2',
              effective_at: '2027-06-30T12:00:00.000Z',
              delivered: false,
            },
          },
        ],
      }),
    );
    // Each line is its own block span, so join them with a space to read the item.
    const items = [...el.querySelectorAll('[data-testid="billing-policy-version"]')].map((n) =>
      [...n.querySelectorAll('span')]
        .map((span) => span.textContent?.replace(/\s+/g, ' ').trim())
        .join(' '),
    );
    expect(items[0]).toBe(
      'Listing Accuracy Policy Version 1.1, in effect since Jan 15, 2027. Its change email reached the company on Dec 2, 2026.',
    );
    expect(items[1]).toBe(
      'Review Guidelines Version 1.0, recorded when the company accepted the Vendor Terms on Nov 20, 2026. Not bound by version 1.1: its change email did not reach the company before it took effect. Version 1.2 takes effect on Jun 30, 2027. Its change email has not reached the company yet. Send it again from the Legal page.',
    );
  });

  it('says when no version is recorded', () => {
    const { el } = mount(
      makeBilling({
        policy_versions: [
          { ...base, policy: 'listing_accuracy', version: null, basis: 'none', since: null },
        ],
      }),
    );
    expect(el.querySelector('[data-testid="billing-policy-version"]')?.textContent).toContain(
      'No version recorded.',
    );
  });
});

describe('toBillingLicenseRow', () => {
  it('formats a date-only end without shifting it a day', () => {
    const row = toBillingLicenseRow(makeLicense({ ends_at: '2027-09-01' }), 'en-US');
    expect(row.endsLabel).toBe('Sep 1, 2027');
  });

  it('reads a Stripe license with no end as monthly', () => {
    const row = toBillingLicenseRow(makeLicense({ source: 'stripe', ends_at: null }), 'en-US');
    expect(row.endsLabel).toBe('Monthly, renews');
  });

  it('reads any other source with no end as no end date, never monthly', () => {
    for (const source of ['complimentary', 'invoice']) {
      const row = toBillingLicenseRow(makeLicense({ source, ends_at: null }), 'en-US');
      expect(row.endsLabel).toBe('No end date');
    }
  });

  it('shows the day an ended license ended, not its term end (AECI-1866)', () => {
    const row = toBillingLicenseRow(
      makeLicense({
        live: false,
        ends_at: '2027-11-16',
        ended_at: '2026-11-16T10:00:00.000Z',
        end_reason: 'released',
      }),
      'en-US',
    );
    expect(row.endsLabel).toBe('Nov 16, 2026');
  });

  it('shows an unknown source token as is', () => {
    expect(toBillingLicenseRow(makeLicense({ source: 'barter' }), 'en-US').sourceLabel).toBe(
      'barter',
    );
  });
});

describe('BillingLicensesTable on the console recipe (AECI-2124)', () => {
  it('puts each section on a flat console panel under the host stack', () => {
    const { el } = mount(makeBilling());
    expect(el.className).toContain('grid');
    const panels = el.querySelectorAll('section');
    expect(panels.length).toBeGreaterThan(0);
    for (const panel of panels) {
      expect(panel.className).toContain('rounded-panel');
      expect(panel.className).toContain('border');
      expect(panel.className).not.toContain('shadow');
      // A panel heading is a bare h3: the global heading size, no utilities.
      const heading = panel.querySelector('h3')!;
      expect(heading.className).not.toMatch(/text-|font-|uppercase|tracking/);
    }
  });

  it('draws every table in a labelled scroll region named by its caption', () => {
    const { el } = mount(makeBilling());
    const regions = el.querySelectorAll('[role="region"]');
    expect(regions.length).toBeGreaterThan(0);
    for (const region of regions) {
      expect(region.getAttribute('tabindex')).toBe('0');
      const caption = el.querySelector(`[id="${region.getAttribute('aria-labelledby')}"]`)!;
      expect(caption.tagName).toBe('CAPTION');
    }
  });

  it('shows the status as dense chips: live, ended and cancels at term end', () => {
    const { el } = mount(
      makeBilling({
        licenses: [
          makeLicense({ cancel_at_term_end: true, cancel_reason: 'vendor-banned' }),
          makeLicense({
            id: '00000000-0000-4000-8000-000000000002',
            live: false,
            ended_at: '2026-10-30T00:00:00.000Z',
            end_reason: 'lapsed',
          }),
        ],
      }),
    );
    const rows = el.querySelectorAll('[data-testid="billing-license-row"]');
    const live = rows[0]!.querySelector('[data-testid="billing-license-status"]')!;
    expect(live.tagName).toBe('AEC-CHIP');
    expect(live.textContent?.trim()).toBe('Live');
    expect(rows[0]!.querySelector('[data-testid="billing-license-cancel"]')!.tagName).toBe(
      'AEC-CHIP',
    );
    expect(
      rows[1]!.querySelector('[data-testid="billing-license-status"]')!.textContent?.trim(),
    ).toContain('Ended');
  });

  it('marks a banned owner seat with a chip', () => {
    const { el } = mount(makeBilling());
    const chip = el.querySelector(
      'section[aria-labelledby="admin-vendor-billing-account"] aec-chip',
    );
    expect(chip?.textContent?.trim()).toBe('Banned');
  });
});

describe('the Billing status keys (AECI-2124)', () => {
  it('maps every grant and release status to a console key', () => {
    expect(licenseGrantStatusKey('pending_acceptance')).toBe('waitingForAcceptance');
    expect(licenseGrantStatusKey('accepted')).toBe('accepted');
    expect(licenseGrantStatusKey('withdrawn')).toBe('withdrawn');
    expect(licenseGrantStatusKey('expired')).toBe('expiredNeverAccepted');
    expect(licenseGrantStatusKey('something_new')).toBe('unknown');
    expect(licenseReleaseStatusKey('open')).toBe('open');
    expect(licenseReleaseStatusKey('approved')).toBe('approved');
    expect(licenseReleaseStatusKey('declined')).toBe('declined');
  });
});
