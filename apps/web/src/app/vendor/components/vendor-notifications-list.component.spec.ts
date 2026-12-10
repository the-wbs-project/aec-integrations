/**
 * AECI-606 — `VendorNotificationsList`: §7.2's in-portal list, rendered on the
 * §6 tab.
 *
 * These rows are a 90-day archive of what was **emailed**, not live state, so
 * the load-bearing assertions are that it stays collapsed and says so, and that
 * every detector the endpoint can return has a title.
 *
 * AECI-961 renamed `aeci-denied` to `claim-denied` and gave it a counterparty
 * finding, so it is now a vendor-visible row rather than an ops-only one that had
 * to be filtered out. The filter that remains is on the empty title, not on the
 * detector name.
 *
 * AECI-631 adds the "N new" count (`STAGE_2_REALTIME_SPEC.md` §6.2). Its
 * assertions are mostly about what the count must NOT become: it starts at zero,
 * it is a count on the summary line and not a banner, and it never claims
 * anything about state — only about this session.
 */
import { provideHttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VendorAttestationNotification, VendorNotification } from '@aeci/shared';

import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import { VENDOR_INTEGRATIONS_FIXTURE, VENDOR_NOTIFICATIONS_FIXTURE } from '../vendor-fixtures';
import { VendorPortalStore } from '../vendor-portal-store';

import { VendorNotificationsList } from './vendor-notifications-list';

let getNotifications: ReturnType<typeof vi.fn>;

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

beforeEach(() => {
  TestBed.resetTestingModule();
  getNotifications = vi.fn().mockResolvedValue({ notifications: VENDOR_NOTIFICATIONS_FIXTURE });
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideRouter([]),
      { provide: VendorApi, useValue: { getNotifications } as Partial<VendorApi> },
      VendorPortalStore,
    ],
  });
});
afterEach(() => vi.restoreAllMocks());

async function create(): Promise<ComponentFixture<VendorNotificationsList>> {
  const fixture = TestBed.createComponent(VendorNotificationsList);
  fixture.detectChanges();
  await flush();
  fixture.detectChanges();
  return fixture;
}

const el = (fixture: ComponentFixture<VendorNotificationsList>) =>
  fixture.nativeElement as HTMLElement;
const text = (fixture: ComponentFixture<VendorNotificationsList>) => el(fixture).textContent ?? '';

describe('VendorNotificationsList', () => {
  it('is a collapsed disclosure that frames the rows as historical', async () => {
    const fixture = await create();

    // Rendered prominently, a three-week-old "Vendors disagree" row would sit
    // above a lane whose badge now reads `confirmed`.
    expect(el(fixture).querySelector('details')?.hasAttribute('open')).toBe(false);
    expect(text(fixture)).toContain('last 90 days');
    expect(text(fixture)).toContain('state at the time it was recorded');
    // AECI-1204: a row is recorded whether or not the seat was emailed, so the
    // framing must not claim every reminder reached the inbox.
    expect(text(fixture)).toContain('may not have reached your inbox');
  });

  it('renders one row per vendor-facing detector, with its title', async () => {
    const body = text(await create());
    expect(body).toContain('Vendors disagree about this flow');
    expect(body).toContain('Waiting on the other vendor');
    expect(body).toContain('Time to re-confirm this flow');
  });

  it('counts only vendor-facing rows in the summary', async () => {
    const fixture = await create();
    expect(el(fixture).querySelector('summary')?.textContent).toContain('(3)');
  });

  it.each([
    ['submitted', 'Another vendor requested a change on your integration'],
    ['withdrawn', 'A change request on your integration was withdrawn'],
    ['accepted', 'Your change request was accepted'],
    ['declined', 'Your change request was declined'],
  ] as const)('renders a contest `%s` row with its own title (AECI-1008)', async (event, title) => {
    const withContest: readonly VendorNotification[] = [
      ...VENDOR_NOTIFICATIONS_FIXTURE,
      {
        kind: 'contest',
        id: '00000000-0000-4000-8000-00000000c0de',
        event,
        contest_id: '00000000-0000-4000-8000-00000000c0df',
        integration_id: '00000000-0000-4000-8000-00000000c0e0',
        integration_name: 'Summit ↔ Procore',
        field: 'docs_url',
        pair_path: '/products/procore/integrations/summit',
        created_at: '2026-09-18T12:00:00.000Z',
        recipient_role: null,
        protest_closes_at: null,
        reply_due_at: null,
        cooldown_until: null,
      },
    ];
    getNotifications.mockResolvedValue({ notifications: withContest });

    const fixture = await create();
    const items = [...el(fixture).querySelectorAll('li')];
    expect(items).toHaveLength(4);
    const row = items.find((li) => li.textContent?.includes(title));
    expect(row).toBeDefined();
    // The field is named as a vendor reads it, then the integration.
    expect(row!.textContent).toContain('Documentation link');
    expect(row!.textContent).toContain('Summit ↔ Procore');
    expect(row!.querySelector('a')?.getAttribute('href')).toBe(
      '/products/procore/integrations/summit',
    );
    expect(el(fixture).querySelector('summary')?.textContent).toContain('(4)');
  });

  // AECI-1009: the protest events, the seat-dependent decisions, the declined note
  // that offers a review only with a date, and the skew fallback.
  it.each([
    [
      'protested',
      null,
      'asked AEC Integrations to review a change request on your integration',
      'reply once',
    ],
    ['protest_replied', null, 'The owner replied to your review request', null],
    ['protest_withdrawn', null, 'A review request on your integration was withdrawn', null],
    [
      'protest_upheld',
      'submitter',
      'AEC Integrations agrees with your change request',
      'Only the owner can change it',
    ],
    [
      'protest_upheld',
      'owner',
      'AEC Integrations agrees with a change request on your integration',
      'This is advice',
    ],
    [
      'protest_rejected',
      'submitter',
      'AEC Integrations agrees with the owner',
      "can't request a change to this field again",
    ],
    ['protest_rejected', 'owner', 'AEC Integrations agrees with your decision', null],
    [
      'declined',
      null,
      'Your change request was declined',
      'you can ask AEC Integrations to review it until',
    ],
    ['brand_new_event', null, 'An update on a change request', null],
  ] as const)('renders `%s` (%s) with its title and note', async (event, role, title, note) => {
    const row: VendorNotification = {
      kind: 'contest',
      id: '00000000-0000-4000-8000-00000000c0d0',
      event: event as never,
      contest_id: '00000000-0000-4000-8000-00000000c0df',
      integration_id: '00000000-0000-4000-8000-00000000c0e0',
      integration_name: 'Summit ↔ Procore',
      field: 'name',
      pair_path: null,
      created_at: '2026-09-18T12:00:00.000Z',
      recipient_role: role,
      protest_closes_at: event === 'declined' ? '2026-10-18T12:00:00.000Z' : null,
      reply_due_at: event === 'protested' ? '2026-10-02T12:00:00.000Z' : null,
      cooldown_until: event === 'protest_rejected' ? '2026-12-17T12:00:00.000Z' : null,
    };
    getNotifications.mockResolvedValue({ notifications: [row] });
    const fixture = await create();
    const li = el(fixture).querySelector('li')!;
    expect(li.textContent).toContain(title);
    if (note) expect(li.textContent).toContain(note);
  });

  it('renders an integration claim row, naming the owner and the integration (AECI-1005)', async () => {
    const withClaim: readonly VendorNotification[] = [
      ...VENDOR_NOTIFICATIONS_FIXTURE,
      {
        kind: 'integration_claim',
        id: '00000000-0000-4000-8000-00000000c1a1',
        integration_id: '00000000-0000-4000-8000-00000000c1a2',
        integration_name: 'Summit ↔ Procore',
        owner_name: 'Summit Software',
        pair_path: '/products/procore/integrations/summit',
        created_at: '2026-09-21T12:00:00.000Z',
      },
    ];
    getNotifications.mockResolvedValue({ notifications: withClaim });

    const fixture = await create();
    const row = [...el(fixture).querySelectorAll('li')].find((li) =>
      li.textContent?.includes('The owner claimed an integration on your product'),
    );
    expect(row).toBeDefined();
    expect(row!.textContent).toContain('Summit Software');
    expect(row!.textContent).toContain('Summit ↔ Procore');
    // AECI-1023: what the claim means for the other side, and its recourse.
    expect(row!.textContent).toContain('AEC Integrations no longer updates them');
    expect(row!.textContent).toContain('request a change to the Owner field');
    expect(row!.querySelector('a')?.getAttribute('href')).toBe(
      '/products/procore/integrations/summit',
    );
    expect(el(fixture).querySelector('summary')?.textContent).toContain('(4)');
  });

  it.each([
    ['declined', 'The value on record stays as it is.'],
    ['closed_by_retire', 'Restoring the integration does not reopen your change request.'],
    ['submitted', 'Accept or decline it under Change requests in Messages.'],
  ] as const)('explains a contest `%s` row under its title (AECI-1023)', async (event, note) => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'contest',
          id: '00000000-0000-4000-8000-00000000c0de',
          event,
          contest_id: '00000000-0000-4000-8000-00000000c0df',
          integration_id: '00000000-0000-4000-8000-00000000c0e0',
          integration_name: 'Summit ↔ Procore',
          field: 'docs_url',
          pair_path: null,
          created_at: '2026-09-18T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain(note);
    // AECI-1009's protest is designed, not built, so no row may offer one.
    expect(body).not.toMatch(/protest|appeal/i);
  });

  it('gives an accepted contest no note, because when the page changes depends on the row', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'contest',
          id: '00000000-0000-4000-8000-00000000c0de',
          event: 'accepted',
          contest_id: '00000000-0000-4000-8000-00000000c0df',
          integration_id: '00000000-0000-4000-8000-00000000c0e0',
          integration_name: 'Summit ↔ Procore',
          field: 'docs_url',
          pair_path: null,
          created_at: '2026-09-18T12:00:00.000Z',
        },
      ],
    });
    const fixture = await create();
    const row = el(fixture).querySelector('li')!;
    // Title, then the detail line. No note paragraph between them.
    expect(row.querySelectorAll('p')).toHaveLength(2);
  });

  it.each([
    ['retired', 'Nothing was deleted, and the owner can restore it.'],
    ['restored', 'It is back on the public site as it was before it was retired.'],
  ] as const)('explains an integration `%s` row (AECI-1023)', async (event, note) => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'integration_retire',
          id: '00000000-0000-4000-8000-00000000c2a1',
          event,
          integration_id: '00000000-0000-4000-8000-00000000c2a2',
          integration_name: 'Summit ↔ Procore',
          owner_name: 'Summit Software',
          retired_by: 'owner',
          pair_path: null,
          created_at: '2026-09-21T12:00:00.000Z',
        },
      ],
    });
    expect(text(await create())).toContain(note);
  });

  it.each([
    [
      'retired',
      'AEC Integrations retired an integration on your product',
      'only AEC Integrations can restore it',
    ],
    [
      'restored',
      'AEC Integrations restored an integration on your product',
      'It is back on the public site',
    ],
  ] as const)(
    'names AEC Integrations as the actor on an admin `%s` row (AECI-1046)',
    async (event, title, note) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'integration_retire',
            id: '00000000-0000-4000-8000-00000000c2b1',
            event,
            integration_id: '00000000-0000-4000-8000-00000000c2b2',
            integration_name: 'Summit ↔ Procore',
            owner_name: 'Summit Software',
            retired_by: 'aeci',
            pair_path: null,
            created_at: '2026-09-22T12:00:00.000Z',
          },
        ],
      });
      const body = text(await create());
      expect(body).toContain(title);
      expect(body).toContain(note);
      // The owner did not act, so its name is not shown as if it had.
      expect(body).not.toContain('Summit Software');
      expect(body).not.toContain('The owner retired');
    },
  );

  it("shows AECi's reason on the owner's retire row, and none on a row without one (AECI-1159)", async () => {
    const row = {
      kind: 'integration_retire' as const,
      event: 'retired' as const,
      integration_id: '00000000-0000-4000-8000-00000000c2b2',
      integration_name: 'Summit ↔ Procore',
      owner_name: 'Summit Software',
      retired_by: 'aeci' as const,
      pair_path: null,
      created_at: '2026-09-22T12:00:00.000Z',
    };
    getNotifications.mockResolvedValue({
      notifications: [
        {
          ...row,
          id: '00000000-0000-4000-8000-00000000c2e1',
          reason: 'Names a product you do not sell.',
        },
        { ...row, id: '00000000-0000-4000-8000-00000000c2e2', reason: null },
      ],
    });
    const fixture = await create();
    const items = [...el(fixture).querySelectorAll('li')].map((li) => li.textContent ?? '');
    expect(items[0]).toContain('Reason: Names a product you do not sell.');
    expect(items[1]).not.toContain('Reason:');
  });

  it('says the retire followed a not offered report on the owner’s row (AECI-2170)', async () => {
    const row = {
      kind: 'integration_retire' as const,
      event: 'retired' as const,
      integration_id: '00000000-0000-4000-8000-00000000c2b2',
      integration_name: 'Summit ↔ Procore',
      owner_name: 'Summit Software',
      retired_by: 'aeci' as const,
      reason: 'Summit confirmed it no longer offers this.',
      pair_path: null,
      created_at: '2026-09-22T12:00:00.000Z',
    };
    getNotifications.mockResolvedValue({
      notifications: [
        {
          ...row,
          id: '00000000-0000-4000-8000-00000000c2e3',
          existence_report_id: '00000000-0000-4000-8000-00000000c2e9',
        },
        { ...row, id: '00000000-0000-4000-8000-00000000c2e4', existence_report_id: null },
      ],
    });
    const fixture = await create();
    const items = [...el(fixture).querySelectorAll('li')].map((li) => li.textContent ?? '');
    expect(items[0]).toContain('Reason: Summit confirmed it no longer offers this.');
    expect(items[0]).toContain('This followed a report that the integration is not offered.');
    expect(items[1]).not.toContain('not offered');
  });

  it.each([
    [
      'field_overridden',
      {
        integration_id: '00000000-0000-4000-8000-00000000c2f2',
        integration_name: 'Summit ↔ Procore',
        field: 'name',
        pair_path: '/products/procore/integrations/summit',
      },
      'AEC Integrations changed a detail on an integration you own',
      'Summit ↔ Procore',
    ],
    [
      'logo_overridden',
      { logo_subject: { type: 'product', slug: 'summit', name: 'Summit' } },
      'AEC Integrations replaced a product logo',
      'Summit',
    ],
    [
      'logo_overridden',
      { logo_subject: { type: 'vendor', slug: 'summit-software', name: 'Summit Software' } },
      'AEC Integrations replaced your company logo',
      'Summit Software',
    ],
    [
      'seat_revoked',
      { seat_name: 'Pat Example' },
      'AEC Integrations removed a seat from your vendor account',
      'Pat Example',
    ],
    [
      'license_revoked',
      { license_product: { slug: 'summit', name: 'Summit Field' } },
      'AEC Integrations ended a Managed subscription',
      'Summit Field is on the Free plan now. Everything you entered stays live',
    ],
  ] as const)(
    'renders an AECi override `%s` row with its reason and the dispute route (AECI-1159)',
    async (event, extra, title, detail) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'aeci_override',
            id: '00000000-0000-4000-8000-00000000c2f1',
            event,
            reason: 'The value on record was wrong.',
            integration_id: null,
            integration_name: null,
            field: null,
            pair_path: null,
            logo_subject: null,
            seat_name: null,
            created_at: '2026-10-04T12:00:00.000Z',
            ...extra,
          },
        ],
      });
      const fixture = await create();
      const body = text(fixture);
      expect(body).toContain(title);
      expect(body).toContain(detail);
      expect(body).toContain('Reason: The value on record was wrong.');
      expect(body).toContain('support@aecintegrations.com');
      // It is not misread as an attestation row.
      expect(body).toContain('Recent notifications (1)');
      const pairLink = [...el(fixture).querySelectorAll('a')].find((a) =>
        a.textContent?.includes('View the integration page'),
      );
      expect(!!pairLink).toBe(event === 'field_overridden');
    },
  );

  it.each([
    [
      'license_release_approved',
      'AEC Integrations took a subscription off a product early, as you asked',
      'The subscription is back in your pool',
      false,
    ],
    [
      'license_release_declined',
      'AEC Integrations declined your request to free a subscription early',
      'The subscription stays on the product until it renews. Reason: Not before renewal.',
      true,
    ],
  ] as const)(
    'renders an early-unassign decision `%s` row, with no dispute line (AECI-1373)',
    async (event, title, note, showsReason) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'aeci_override',
            id: '00000000-0000-4000-8000-00000000c2f3',
            event,
            reason: 'Not before renewal.',
            integration_id: null,
            integration_name: null,
            field: null,
            pair_path: null,
            logo_subject: null,
            seat_name: null,
            record_subject: { type: 'product', slug: 'summit', name: 'Summit Coordination' },
            created_at: '2026-10-04T12:00:00.000Z',
          },
        ],
      });
      const fixture = await create();
      const body = text(fixture);
      expect(body).toContain(title);
      expect(body).toContain('Summit Coordination');
      expect(body).toContain(note);
      expect(body.includes('Reason: Not before renewal.')).toBe(showsReason);
      expect(body).not.toContain('If you think this is wrong');
    },
  );

  it.each([
    ['vendor', 'AEC Integrations removed your company logo'],
    ['product', 'AEC Integrations removed a product logo'],
  ] as const)(
    'says a removed %s logo was removed, not replaced (AECI-1159)',
    async (type, title) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'aeci_override',
            id: '00000000-0000-4000-8000-00000000c2f5',
            event: 'logo_overridden',
            reason: 'The logo belonged to another company.',
            integration_id: null,
            integration_name: null,
            field: null,
            pair_path: null,
            logo_subject: { type, slug: 'summit', name: 'Summit' },
            logo_cleared: true,
            seat_name: null,
            created_at: '2026-10-04T12:00:00.000Z',
          },
        ],
      });
      const body = text(await create());
      expect(body).toContain(title);
      expect(body).toContain('The public site no longer shows a logo for it.');
      expect(body).not.toContain('replaced');
      expect(body).not.toContain('The new logo is live');
    },
  );

  it('says an unassigned license revoke changed no plan (AECI-1371)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c2f9',
          event: 'license_revoked',
          reason: 'Granted by mistake.',
          integration_id: null,
          integration_name: null,
          field: null,
          pair_path: null,
          logo_subject: null,
          seat_name: null,
          license_product: null,
          created_at: '2026-10-04T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations ended a Managed subscription');
    expect(body).toContain('The subscription was not on a product, so no product changed plan.');
    expect(body).toContain('Reason: Granted by mistake.');
    expect(body).not.toContain('Free plan');
  });

  it.each([
    ['BIM Authoring, Estimating', 'The terms are now BIM Authoring, Estimating.'],
    [null, 'AEC Integrations removed every term.'],
  ] as const)(
    'names a corrected facet and its terms (AECI-1382), value %s',
    async (value, note) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'aeci_override',
            id: '00000000-0000-4000-8000-00000000c2fa',
            event: 'field_corrected',
            reason: 'The product is not an estimating tool.',
            integration_id: null,
            integration_name: null,
            field: 'category_slugs',
            pair_path: null,
            logo_subject: null,
            seat_name: null,
            record_subject: { type: 'product', slug: 'summit', name: 'Summit Coordination' },
            value,
            created_at: '2026-10-04T12:00:00.000Z',
          },
        ],
      });
      const body = text(await create());
      expect(body).toContain('AEC Integrations corrected a detail and locked it');
      expect(body).toContain('Categories');
      expect(body).toContain('Summit Coordination');
      expect(body).toContain(note);
      expect(body).not.toContain('(cleared)');
      expect(body).not.toContain('The new value');
    },
  );

  it('says AECi hid a listing, why, and that the portal still works (AECI-1238)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c300',
          event: 'listing_hidden',
          reason: 'A court order names this listing.',
          integration_id: null,
          integration_name: null,
          field: null,
          pair_path: null,
          logo_subject: null,
          seat_name: null,
          record_subject: { type: 'vendor', slug: 'summit-bim', name: 'Summit BIM' },
          value: null,
          license_product: null,
          hide_kind: 'lawful_order',
          hide_clear_kind: null,
          created_at: '2026-11-09T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations hid Summit BIM from the public site');
    expect(body).toContain('Lawful order');
    expect(body).toContain('Your portal still works and your edits still save.');
    expect(body).toContain('Reason: A court order names this listing.');
    expect(body).toContain('email support@aecintegrations.com and quote this message');
  });

  it('names a hidden product as discontinued, not defunct (AECI-1238)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c302',
          event: 'listing_hidden',
          reason: 'The product was discontinued.',
          integration_id: null,
          integration_name: null,
          field: null,
          pair_path: null,
          logo_subject: null,
          seat_name: null,
          record_subject: { type: 'product', slug: 'old-tool', name: 'Old Tool' },
          value: null,
          license_product: null,
          hide_kind: 'defunct',
          hide_clear_kind: null,
          created_at: '2026-11-09T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('Product is discontinued');
    expect(body).not.toContain('Company is defunct');
  });

  it('says AECi put a listing back, with its reason and no dispute line (AECI-1238)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c301',
          event: 'listing_restored',
          reason: 'The complaint was withdrawn.',
          integration_id: null,
          integration_name: null,
          field: null,
          pair_path: null,
          logo_subject: null,
          seat_name: null,
          record_subject: { type: 'product', slug: 'summit', name: 'Summit Coordination' },
          value: null,
          license_product: null,
          hide_kind: null,
          hide_clear_kind: null,
          created_at: '2026-11-09T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations put Summit Coordination back on the public site');
    expect(body).toContain('It is back on the public site and in search, as it was.');
    expect(body).toContain('Reason: The complaint was withdrawn.');
    expect(body).not.toContain('If you think this is wrong');
  });

  it('says AECi hid one value while it checks it, never that it is wrong (AECI-1238)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c310',
          event: 'field_hidden',
          reason: 'A reader sent a page that shows another headquarters.',
          field: 'headquarters',
          hide_clear_kind: null,
          integration_id: null,
          integration_name: null,
          pair_path: null,
          logo_subject: null,
          seat_name: null,
          record_subject: { type: 'vendor', slug: 'summit-bim', name: 'Summit BIM' },
          value: null,
          license_product: null,
          hide_kind: null,
          created_at: '2026-11-09T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain(
      'AEC Integrations hid a detail from your public page while it checks it',
    );
    expect(body).toContain('Headquarters');
    expect(body).toContain('Summit BIM');
    expect(body).toContain('Hiding it is not a finding that it is wrong.');
    expect(body).toContain('saving a change to it ends the hide');
    expect(body).toContain('Reason: A reader sent a page that shows another headquarters.');
    expect(body).toContain('email support@aecintegrations.com and quote this message');
  });

  it('says a hidden value is back, with no dispute line (AECI-1238)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c311',
          event: 'field_hide_cleared',
          reason: 'We checked the source and the value stands.',
          field: 'headquarters',
          hide_clear_kind: 'restored',
          integration_id: null,
          integration_name: null,
          pair_path: null,
          logo_subject: null,
          seat_name: null,
          record_subject: { type: 'vendor', slug: 'summit-bim', name: 'Summit BIM' },
          value: null,
          license_product: null,
          hide_kind: null,
          created_at: '2026-11-09T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations put a detail back on your public page');
    expect(body).toContain('The value is back on your public page, as you entered it.');
    expect(body).toContain('Reason: We checked the source and the value stands.');
    expect(body).not.toContain('If you think this is wrong');
  });

  it('says AECi corrected a value it had under review, with the dispute line (AECI-1238)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c312',
          event: 'field_hide_cleared',
          reason: 'The registry lists another city.',
          field: 'headquarters',
          hide_clear_kind: 'corrected',
          integration_id: null,
          integration_name: null,
          pair_path: null,
          logo_subject: null,
          seat_name: null,
          record_subject: { type: 'vendor', slug: 'summit-bim', name: 'Summit BIM' },
          value: null,
          license_product: null,
          hide_kind: null,
          created_at: '2026-11-09T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations corrected a detail it had under review');
    expect(body).toContain('replaced it with a corrected value');
    expect(body).toContain('email support@aecintegrations.com and quote this message');
  });

  it('names the overwritten field in the note (AECI-1159)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c2f5',
          event: 'field_overridden',
          reason: 'The value on record was wrong.',
          integration_id: '00000000-0000-4000-8000-00000000c2f6',
          integration_name: 'Summit ↔ Procore',
          field: 'name',
          pair_path: '/products/procore/integrations/summit',
          logo_subject: null,
          seat_name: null,
          created_at: '2026-10-04T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain(
      'We accepted a change request to the Name field. The new value is now live.',
    );
    expect(body).not.toContain('on it');
  });

  it('tells a reassigned owner it no longer holds the integration (AECI-1159)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c2f3',
          event: 'field_overridden',
          reason: 'The other vendor builds it.',
          integration_id: '00000000-0000-4000-8000-00000000c2f4',
          integration_name: 'Summit ↔ Procore',
          field: 'owner',
          pair_path: '/products/procore/integrations/summit',
          logo_subject: null,
          seat_name: null,
          created_at: '2026-10-04T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations gave an integration you owned to another vendor');
    expect(body).toContain('You no longer maintain it.');
    expect(body).toContain('support@aecintegrations.com');
    expect(body).not.toContain('changed a detail');
    expect(body).not.toContain('The new value is now live');
  });

  it('names AEC Integrations on a contest its retire closed (AECI-1046)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'contest',
          id: '00000000-0000-4000-8000-00000000c2c1',
          event: 'closed_by_retire',
          contest_id: '00000000-0000-4000-8000-00000000c2c2',
          integration_id: '00000000-0000-4000-8000-00000000c2c3',
          integration_name: 'Summit ↔ Procore',
          field: 'name',
          retired_by: 'aeci',
          pair_path: null,
          created_at: '2026-09-22T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain(
      'Your change request was closed because AEC Integrations retired the integration',
    );
    expect(body).toContain('Only AEC Integrations can restore the integration');
    expect(body).not.toContain('the owner retired');
  });

  it('keeps the owner wording on a retire close with no retired_by (pre-AECI-1046)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'contest',
          id: '00000000-0000-4000-8000-00000000c2d1',
          event: 'closed_by_retire',
          contest_id: '00000000-0000-4000-8000-00000000c2d2',
          integration_id: '00000000-0000-4000-8000-00000000c2d3',
          integration_name: 'Summit ↔ Procore',
          field: 'name',
          pair_path: null,
          created_at: '2026-09-21T12:00:00.000Z',
        },
      ],
    });
    expect(text(await create())).toContain(
      'Your change request was closed because the owner retired the integration',
    );
  });

  it('titles and explains a contest a promote move closed (AECI-1120)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'contest',
          id: '00000000-0000-4000-8000-00000000c2e1',
          event: 'closed_by_move',
          contest_id: '00000000-0000-4000-8000-00000000c2e2',
          integration_id: '00000000-0000-4000-8000-00000000c2e3',
          integration_name: 'Summit ↔ Procore',
          field: 'mechanism_kind',
          pair_path: '/products/procore/integrations/summit',
          created_at: '2026-10-23T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain(
      'Your change request was closed because the integration is now delivered through a connector',
    );
    expect(body).toContain('does not record how you get it');
    expect(body).not.toContain('retired');
  });

  it('says a request closed because the integration moved (AECI-2453)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'contest',
          id: '00000000-0000-4000-8000-00000000c2f1',
          event: 'closed_by_move',
          cause: 'integration_moved',
          contest_id: '00000000-0000-4000-8000-00000000c2f2',
          integration_id: '00000000-0000-4000-8000-00000000c2f3',
          integration_name: 'Summit ↔ Procore',
          field: 'name',
          pair_path: null,
          created_at: '2026-12-08T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('because this integration moved to another product');
    expect(body).not.toContain('connector');
  });

  it('titles and explains a move in plain words (AECI-2453 / §4.9.7)', async () => {
    const product = (id: string, name: string) => ({ id, name, slug: name.toLowerCase() });
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'integration_move',
          id: '00000000-0000-4000-8000-00000000c4a1',
          integration_id: '00000000-0000-4000-8000-00000000c4a2',
          integration_name: 'Summit ↔ Procore',
          owner_name: 'Summit Software',
          role: 'unchanged',
          from_product: product('p1', 'Acumatica'),
          to_product: product('p2', 'Sage'),
          unchanged_product: product('p3', 'Procore'),
          cleared: { confirmations: 2, contests: 0, reports: 0, links: 0 },
          by_aeci: false,
          pair_path: '/products/procore/integrations/sage',
          created_at: '2026-12-08T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('An integration with Procore moved from Acumatica to Sage');
    expect(body).toContain('The move cleared 2 of your answers.');
    expect(body).not.toMatch(/attestation|endpoint|pair key/i);
  });

  it('titles and explains a move request and AECi’s answer (AECI-2449 / §4.9.8)', async () => {
    const product = (id: string, name: string) => ({ id, name, slug: name.toLowerCase() });
    const notice = (n: number, event: 'submitted' | 'moved' | 'declined') => ({
      kind: 'integration_move_request' as const,
      id: `00000000-0000-4000-8000-00000000c5a${n}`,
      event,
      request_id: '00000000-0000-4000-8000-00000000c5b1',
      integration_id: '00000000-0000-4000-8000-00000000c5b2',
      integration_name: 'Summit ↔ Procore',
      from_product: product('p1', 'Procore Project Financials'),
      to_product: product('p2', 'Procore'),
      requester_name: event === 'submitted' ? 'Sage' : null,
      reason: event === 'declined' ? 'The module is the right product.' : null,
      pair_path: '/products/procore-pf/integrations/sage',
      created_at: `2026-12-0${n}T12:00:00.000Z`,
    });
    getNotifications.mockResolvedValue({
      notifications: [notice(3, 'declined'), notice(2, 'moved'), notice(1, 'submitted')],
    });
    const body = text(await create());
    expect(body).toContain(
      'Sage asked AEC Integrations to move an integration you own from Procore Project Financials to Procore',
    );
    expect(body).toContain(
      'AEC Integrations moved the integration you asked about from Procore Project Financials to Procore',
    );
    expect(body).toContain(
      'AEC Integrations did not move the integration you asked about from Procore Project Financials to Procore',
    );
    expect(body).toContain('Reason: The module is the right product.');
    expect(body).not.toMatch(/attestation|endpoint|pair key|lane/i);
  });

  it('titles and explains an integration another vendor added (AECI-1011 / AECI-1023)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'integration_create',
          id: '00000000-0000-4000-8000-00000000c3a1',
          integration_id: '00000000-0000-4000-8000-00000000c3a2',
          integration_name: 'Summit ↔ Procore',
          owner_name: 'Summit Software',
          pair_path: null,
          created_at: '2026-09-22T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('Another company added an integration with your product');
    expect(body).toContain('the company that added it owns it');
    expect(body).toContain('Summit Software');
  });

  it('renders a thread message row and links it to the thread page by id (AECI-1539, AECI-1551)', async () => {
    const integration = VENDOR_INTEGRATIONS_FIXTURE.integrations[0]!;
    TestBed.overrideProvider(VendorApi, {
      useValue: {
        getNotifications,
        getIntegrations: vi.fn().mockResolvedValue(VENDOR_INTEGRATIONS_FIXTURE),
      } as Partial<VendorApi>,
    });
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'thread_message',
          id: '00000000-0000-4000-8000-00000000e1a1',
          thread_id: '00000000-0000-4000-8000-00000000e1a2',
          message_id: '00000000-0000-4000-8000-00000000e1a3',
          claim_id: '00000000-0000-4000-8000-00000000e1a4',
          integration_id: integration.id,
          data_object: { slug: 'drawings', name: 'Drawings' },
          from_vendor_name: 'Procore Technologies',
          pair_path: null,
          created_at: '2026-10-29T12:00:00.000Z',
        },
      ],
    });
    const fixture = await create();
    await flush();
    fixture.detectChanges();
    const row = el(fixture).querySelector('li')!;
    expect(row.textContent).toContain('Procore Technologies sent a message about Drawings');
    // AECI-1551: the thread's one permanent page, not the integration page.
    expect(row.querySelector('[data-testid="notification-page-link"]')).toBeNull();
    const link = row.querySelector('[data-testid="notification-thread-link"]');
    expect(link?.textContent).toContain('Read the conversation');
    expect(link?.getAttribute('href')).toContain('/threads/00000000-0000-4000-8000-00000000e1a2');
    // Not an attestation row: it is counted and never filtered out.
    expect(el(fixture).querySelector('summary')?.textContent).toContain('(1)');
  });

  it('renders a thread closed row and links it to the thread page by id (AECI-1548)', async () => {
    const threadId = '00000000-0000-4000-8000-00000000e2a2';
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'thread_closed',
          id: '00000000-0000-4000-8000-00000000e2a1',
          thread_id: threadId,
          closed_reason: 'claim_removed',
          data_object: { slug: 'drawings', name: 'Drawings' },
          other_vendor_name: 'Procore Technologies',
          created_at: '2026-10-30T12:00:00.000Z',
        },
        {
          kind: 'thread_closed',
          id: '00000000-0000-4000-8000-00000000e2a3',
          thread_id: '00000000-0000-4000-8000-00000000e2a4',
          closed_reason: 'retired',
          data_object: null,
          other_vendor_name: null,
          created_at: '2026-10-29T12:00:00.000Z',
        },
      ],
    });
    const fixture = await create();
    await flush();
    fixture.detectChanges();
    const [removed, retired] = Array.from(el(fixture).querySelectorAll('li'));
    expect(removed!.textContent).toContain(
      'Your conversation with Procore Technologies about Drawings closed',
    );
    expect(removed!.textContent).toContain('The row was removed from the directory.');
    const link = removed!.querySelector('[data-testid="notification-thread-link"]');
    expect(link?.textContent).toContain('Read the conversation');
    expect(link?.getAttribute('href')).toContain(`/threads/${threadId}`);
    expect(retired!.textContent).toContain('A conversation about a data row closed');
    expect(retired!.textContent).toContain('The integration was retired.');
    expect(el(fixture).querySelector('summary')?.textContent).toContain('(2)');
  });

  it('says why a thread closed when AECi moved the integration (AECI-2452)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'thread_closed',
          id: '00000000-0000-4000-8000-00000000e2b1',
          thread_id: '00000000-0000-4000-8000-00000000e2b2',
          closed_reason: 'claim_removed',
          cause: 'integration_moved',
          data_object: { slug: 'drawings', name: 'Drawings' },
          other_vendor_name: 'Procore Technologies',
          created_at: '2026-10-30T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations moved the integration to another product');
    expect(body).not.toContain('The row was removed from the directory.');
  });

  it('renders the AECi move with both products and the reason (AECI-2452)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'aeci_override',
          id: '00000000-0000-4000-8000-00000000c2fb',
          event: 'integration_moved',
          reason: 'Beta was retired by its vendor.',
          integration_id: '00000000-0000-4000-8000-00000000c2fc',
          integration_name: 'Summit for Gamma',
          field: null,
          pair_path: '/products/gamma/integrations/summit',
          logo_subject: null,
          seat_name: null,
          move_from_product: { slug: 'beta', name: 'Beta' },
          move_to_product: { slug: 'gamma', name: 'Gamma' },
          created_at: '2026-10-04T12:00:00.000Z',
        },
      ],
    });
    const body = text(await create());
    expect(body).toContain('AEC Integrations moved one of your integrations to another product');
    expect(body).toContain('Summit for Gamma');
    expect(body).toContain('It moved from Beta to Gamma.');
    expect(body).toContain('Reason: Beta was retired by its vendor.');
    expect(body).toContain('support@aecintegrations.com');
  });

  it('renders a new-review row with the product, the quoted headline and a Reviews link (AECI-1180)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'review',
          id: '00000000-0000-4000-8000-00000000d1a1',
          review_id: '00000000-0000-4000-8000-00000000d1a2',
          product: { slug: 'revit', name: 'Revit' },
          review_title: 'Solid for coordination',
          created_at: '2026-10-02T12:00:00.000Z',
        },
      ],
    });
    const fixture = await create();
    const row = el(fixture).querySelector('li')!;
    expect(row.textContent).toContain('A new review of your product was published');
    expect(row.textContent).toContain('Revit');
    expect(row.textContent).toContain('“Solid for coordination”');
    expect(row.textContent).toContain("It is live on your product's public page.");
    const link = row.querySelector('[data-testid="notification-reviews-link"]');
    expect(link?.textContent).toContain("Open the product's reviews");
    expect(link?.getAttribute('href')).toMatch(/\/products\/revit\/reviews$/);
    // Not an attestation row: it is counted and never filtered out.
    expect(el(fixture).querySelector('summary')?.textContent).toContain('(1)');
  });

  it('renders a withdrawn-review row without quoting the review (AECI-2339)', async () => {
    getNotifications.mockResolvedValue({
      notifications: [
        {
          kind: 'review',
          event: 'withdrawn',
          id: '00000000-0000-4000-8000-00000000d1b1',
          review_id: '00000000-0000-4000-8000-00000000d1a2',
          product: { slug: 'revit', name: 'Revit' },
          review_title: 'Solid for coordination',
          created_at: '2026-12-03T12:00:00.000Z',
        },
      ],
    });
    const fixture = await create();
    const row = el(fixture).querySelector('li')!;
    expect(row.textContent).toContain('A reviewer withdrew their review of your product');
    expect(row.textContent).toContain('Revit');
    expect(row.textContent).not.toContain('Solid for coordination');
    expect(row.textContent).toContain('Any reply you posted to it is no longer shown.');
  });

  it.each([
    [false, 'It shows under the original review with its own date.'],
    [true, "Its new ratings now count in your product's averages."],
  ] as const)(
    'renders a published reviewer update row (rerated: %s) with its note and link (AECI-1613)',
    async (rerated, note) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'review_update',
            id: '00000000-0000-4000-8000-00000000d1c1',
            update_id: '00000000-0000-4000-8000-00000000d1c2',
            review_id: '00000000-0000-4000-8000-00000000d1a2',
            product: { slug: 'revit', name: 'Revit' },
            review_title: 'Solid for coordination',
            rerated,
            created_at: '2026-11-06T12:00:00.000Z',
          },
        ],
      });
      const fixture = await create();
      const row = el(fixture).querySelector('li')!;
      expect(row.textContent).toContain('A reviewer added an update to a review of your product');
      expect(row.textContent).toContain('Revit');
      expect(row.textContent).toContain('“Solid for coordination”');
      expect(row.textContent).toContain(note);
      if (!rerated) expect(row.textContent).not.toContain('averages');
      const link = row.querySelector('[data-testid="notification-reviews-link"]');
      expect(link?.getAttribute('href')).toMatch(/\/products\/revit\/reviews$/);
      // Not an attestation row: it is counted and never filtered out.
      expect(el(fixture).querySelector('summary')?.textContent).toContain('(1)');
    },
  );

  it.each([
    ['approved', null, 'Your reply to a review was published', 'It now shows under the review'],
    [
      'rejected',
      'It names the reviewer.',
      'Your reply to a review was not approved',
      'It was not published. Reason: It names the reviewer.',
    ],
    [
      'removed',
      'It is a sales pitch.',
      'Your reply to a review was removed',
      'It no longer shows on the public page. Reason: It is a sales pitch.',
    ],
  ] as const)(
    'renders a reply `%s` decision row with its title and note (AECI-1180)',
    async (event, reason, title, note) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'review_response',
            id: '00000000-0000-4000-8000-00000000d1b1',
            event,
            response_id: '00000000-0000-4000-8000-00000000d1b2',
            review_id: '00000000-0000-4000-8000-00000000d1a2',
            product: { slug: 'revit', name: 'Revit' },
            reason,
            created_at: '2026-10-02T12:00:00.000Z',
          },
        ],
      });
      const fixture = await create();
      const row = el(fixture).querySelector('li')!;
      expect(row.textContent).toContain(title);
      expect(row.textContent).toContain(note);
      expect(row.textContent).toContain('Revit');
      expect(
        row.querySelector('[data-testid="notification-reviews-link"]')?.getAttribute('href'),
      ).toMatch(/\/products\/revit\/reviews$/);
    },
  );

  it.each([
    ['added', 'Procore is now listed.', null],
    ['already_listed', 'Procore Cloud was already listed as Procore.', null],
    ['declined', 'We will not add Procore Cloud.', 'Reason: We list AEC software only.'],
  ] as const)(
    'renders a product request `%s` decision with its sentence (AECI-1377)',
    async (event, title, note) => {
      const declined = event === 'declined';
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'product_request',
            id: '00000000-0000-4000-8000-00000000e1a1',
            event,
            request_id: '00000000-0000-4000-8000-00000000e1a2',
            request_name: event === 'added' ? 'Procore' : 'Procore Cloud',
            product: declined ? null : { slug: 'procore', name: 'Procore' },
            context_product: { slug: 'summit', name: 'Summit' },
            reason: declined ? 'We list AEC software only.' : null,
            created_at: '2026-10-15T12:00:00.000Z',
          },
        ],
      });
      const fixture = await create();
      const row = el(fixture).querySelector('li')!;
      expect(row.textContent).toContain(title);
      expect(row.textContent).toContain('Summit');
      if (note) expect(row.textContent).toContain(note);
      // Not an attestation row: it is counted and never filtered out.
      expect(el(fixture).querySelector('summary')?.textContent).toContain('(1)');
      const link = row.querySelector('[data-testid="notification-request-link"]');
      if (declined) {
        expect(link).toBeNull();
      } else {
        expect(link?.textContent).toContain('Add your integration');
        const href = link?.getAttribute('href') ?? '';
        expect(href).toMatch(/\/products\/summit\/integrations\?/);
        expect(href).toContain('create=open');
        expect(href).toContain('counterpart=procore');
      }
    },
  );

  it.each([
    ['not_authorised', 'Trimble gave this reason: We have not authorised it for our product.'],
    ['unrecognised', 'Trimble gave this reason: The vendor gave another reason.'],
  ] as const)(
    "states a removal's reason `%s` as the vendor's, not as a fact (ruling 66)",
    async (code, line) => {
      getNotifications.mockResolvedValue({
        notifications: [
          {
            kind: 'pair_right',
            id: '00000000-0000-4000-8000-00000000f001',
            event: 'vetoed',
            integration_id: '00000000-0000-4000-8000-00000000f002',
            integration_name: 'Acumatica and Trimble Connect',
            report_kind: null,
            by_vendor_name: 'Trimble',
            reason: 'It is not offered for our product',
            reason_code: code,
            end_reason: null,
            pair_public: false,
            pair_path: null,
            created_at: '2026-11-21T09:30:00.000Z',
          },
        ],
      });
      const body = text(await create());
      expect(body).toContain(line);
      expect(body).not.toContain('Their reason');
      expect(body).not.toContain('It is not offered for our product');
    },
  );

  it('renders and counts a `claim-denied` row (AECI-961)', async () => {
    // It used to be filtered out: the detector was ops-only, so a row reaching a
    // vendor would have had no title. It now carries a counterparty finding, and
    // the vendor is the party that most needs to read it.
    const withDenial: readonly VendorAttestationNotification[] = [
      ...VENDOR_NOTIFICATIONS_FIXTURE,
      { ...VENDOR_NOTIFICATIONS_FIXTURE[0], id: 'denied-row', detector: 'claim-denied' },
    ];
    getNotifications.mockResolvedValue({ notifications: withDenial });

    const fixture = await create();
    expect(el(fixture).querySelectorAll('li')).toHaveLength(4);
    expect(el(fixture).textContent).toContain('The other vendor says this flow does not exist');
    expect(el(fixture).querySelector('summary')?.textContent).toContain('(4)');
  });

  it('renders a row whose snapshot lost its data object and pair path', async () => {
    // The tolerant-mapper case: these rows outlive the code that wrote them.
    const fixture = await create();
    const rows = [...el(fixture).querySelectorAll('li')];
    const degraded = rows[2];
    expect(degraded.textContent).toContain('Time to re-confirm this flow');
    expect(degraded.querySelector('a')).toBeNull();
  });

  it('links a row that has a pair path', async () => {
    const fixture = await create();
    const link = el(fixture).querySelector('a');
    expect(link?.getAttribute('href')).toBe(
      '/products/procore/integrations/summit-model-coordination',
    );
  });

  it('shows an empty state when nothing was sent', async () => {
    getNotifications.mockResolvedValue({ notifications: [] });
    expect(text(await create())).toContain('No notifications in the last 90 days');
  });

  it('offers a retry when the read fails', async () => {
    getNotifications.mockRejectedValueOnce(new Error('offline'));
    const fixture = await create();

    expect(text(fixture)).toContain('Could not load your notifications');
    const retry = [...el(fixture).querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Try again'),
    );
    retry!.click();
    await flush();
    fixture.detectChanges();

    expect(el(fixture).querySelectorAll('li').length).toBe(3);
  });
});

/**
 * AECI-631 / §6.2 — the session-scoped "N new" count.
 *
 * Rule 2 is binding: these rows are historical, so the ONLY honest claim is
 * about this session. Every case below is a way of pinning that boundary.
 */
describe('VendorNotificationsList — "N new" (§6.2)', () => {
  /** A row that did not exist at first load. */
  const arrival = (id: string): VendorAttestationNotification => ({
    ...VENDOR_NOTIFICATIONS_FIXTURE[0],
    id,
    created_at: '2026-08-19T08:00:00.000Z',
  });

  const summary = (fixture: ComponentFixture<VendorNotificationsList>) =>
    el(fixture).querySelector('summary')?.textContent ?? '';

  /** What the §4 poll does: refetch the resource behind this section. */
  async function poll(
    fixture: ComponentFixture<VendorNotificationsList>,
    notifications: readonly VendorNotification[],
  ): Promise<void> {
    getNotifications.mockResolvedValue({ notifications });
    await TestBed.inject(VendorPortalStore).revalidate(['notifications']);
    fixture.detectChanges();
  }

  it('starts at zero: a first load is never "new", however much it contains', async () => {
    const fixture = await create();

    expect(summary(fixture)).toContain('(3)');
    expect(summary(fixture)).not.toContain('new');
  });

  it('counts only what arrived after that baseline', async () => {
    const fixture = await create();
    await poll(fixture, [arrival('row-4'), ...VENDOR_NOTIFICATIONS_FIXTURE]);

    expect(summary(fixture)).toContain('(4)');
    expect(summary(fixture)).toContain('1 new');
  });

  it('does not re-baseline on a later poll, so an unread count keeps accumulating', async () => {
    const fixture = await create();
    await poll(fixture, [arrival('row-4'), ...VENDOR_NOTIFICATIONS_FIXTURE]);
    await poll(fixture, [arrival('row-5'), arrival('row-4'), ...VENDOR_NOTIFICATIONS_FIXTURE]);

    expect(summary(fixture)).toContain('2 new');
  });

  it('survives the tab switch that destroys this component', async () => {
    // The disclosure lives inside the Integrations tab, and the shell's @switch
    // destroys it whenever the vendor looks at Products. A baseline captured in
    // the component would re-capture on the way back — from a list that by then
    // already holds the arrival — and the count would silently read zero.
    const first = await create();
    await poll(first, [arrival('row-4'), ...VENDOR_NOTIFICATIONS_FIXTURE]);
    first.destroy();

    const second = await create();
    expect(summary(second)).toContain('1 new');
  });

  it('baselines an empty archive too, so the first ever nudge counts', async () => {
    getNotifications.mockResolvedValue({ notifications: [] });
    const fixture = await create();
    expect(summary(fixture)).not.toContain('new');

    await poll(fixture, [arrival('row-1')]);
    expect(summary(fixture)).toContain('1 new');
  });

  it('is a count on the summary line, never a banner and never an auto-expand', async () => {
    const fixture = await create();
    await poll(fixture, [arrival('row-4'), ...VENDOR_NOTIFICATIONS_FIXTURE]);

    // Nothing outside the collapsed disclosure mentions it, the disclosure does
    // not open itself, and it is not announced: a historical row promoted to an
    // interruption is exactly the self-contradiction §6.2 forbids.
    const details = el(fixture).querySelector('details');
    expect(details?.hasAttribute('open')).toBe(false);
    expect(
      el(fixture).querySelectorAll('[role="status"], [role="alert"], [aria-live]'),
    ).toHaveLength(0);
    expect(TestBed.inject(VendorPortalAnnouncer).message()).toBe('');

    const outside = (el(fixture).textContent ?? '').replace(details?.textContent ?? '', '');
    expect(outside).not.toContain('new');
  });

  it('counts an arriving `claim-denied` row like any other (AECI-961)', async () => {
    const fixture = await create();
    await poll(fixture, [
      { ...arrival('denied-row'), detector: 'claim-denied' },
      ...VENDOR_NOTIFICATIONS_FIXTURE,
    ]);

    expect(summary(fixture)).toContain('(4)');
    expect(summary(fixture)).toContain('new');
  });
});
