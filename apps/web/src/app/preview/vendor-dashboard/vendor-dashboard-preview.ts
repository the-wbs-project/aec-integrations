import {
  Component,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import type { VendorListingHidden, VendorMeResponse, VendorSeat } from '@aeci/shared';

import { VendorDashboardTabbed } from '../../vendor/vendor-dashboard-tabbed';
import { VENDOR_CREATE_FORM_START_OPEN } from '../../vendor/components/vendor-integration-create';
import { VENDOR_EDIT_FORM_START_OPEN } from '../../vendor/components/vendor-integration-edit-form';
import { VENDOR_RETIRE_CONFIRM_START_OPEN } from '../../vendor/components/vendor-owned-retire';
import { VENDOR_MOVE_WIZARD_START_OPEN } from '../../vendor/integration-detail/integration-move-dialog';
import { VendorApi } from '../../vendor/vendor-api';
import { VendorLegalAcceptanceState } from '../../vendor/vendor-legal-acceptance-state';
import {
  LEGAL_NOTHING_PENDING_FIXTURE,
  LEGAL_OPTIONAL_MANAGED_FIXTURE,
  LEGAL_OPTIONAL_TERMS_FIXTURE,
  LEGAL_REQUIRED_MEMBER_FIXTURE,
  LEGAL_REQUIRED_OWNER_FIXTURE,
} from '../../vendor/vendor-legal-fixtures';
import { VendorPortalStore } from '../../vendor/vendor-portal-store';
import { VendorSuspendedNotice } from '../../vendor/vendor-suspended-notice';
import {
  VENDOR_ME_CONNECTOR_SEAT_FIXTURE,
  VENDOR_ME_DOWNGRADED_FIXTURE,
  VENDOR_ME_EXPIRING_FIXTURE,
  VENDOR_ME_LARGE_CATALOG_FIXTURE,
  VENDOR_ME_FIXTURE,
  VENDOR_ME_UNVERIFIED_FIXTURE,
  VENDOR_SEATS_FIXTURE,
  VENDOR_ME_FREE_FIXTURE,
  VENDOR_ME_PILOT_ENDED_FIXTURE,
  VENDOR_ME_MIXED_FIXTURE,
  VENDOR_ME_PRODUCT_ENDED_FIXTURE,
  VENDOR_ME_REMOVAL_ELECTION_FIXTURE,
  CHECKLIST_MANAGED_STATE,
  CHECKLIST_MIXED_STATE,
  CHECKLIST_PILOT_ENDED_STATE,
  NOTHING_CHECKED,
  type ChecklistFixtureState,
} from '../../vendor/vendor-fixtures';
import { VENDOR_ME_CONNECTOR_SEAT_REVIEW_FIXTURE } from '../../vendor/vendor-catalogue-fixtures';
import { PREVIEW_SYNC_ME } from './preview-sync-fixtures';
import { PREVIEW_SYNC_INTEGRATIONS, PreviewVendorApi } from './preview-vendor-api';

type FixtureKey =
  | 'verified'
  | 'expiring'
  | 'downgraded'
  | 'unverified'
  | 'connector-seat'
  | 'connector-seat-review'
  | 'large-catalog'
  | 'free'
  | 'pilot-ended'
  | 'mixed'
  | 'product-ended'
  | 'removal-election'
  | 'sync-service'
  | 'listing-hidden'
  | 'member'
  | 'legal-required'
  | 'legal-required-member'
  | 'legal-optional-terms'
  | 'legal-optional-managed'
  | 'legal-accepted'
  | 'suspended';

const FIXTURE_KEYS: readonly FixtureKey[] = [
  'verified',
  'expiring',
  'downgraded',
  'unverified',
  'connector-seat',
  'connector-seat-review',
  'large-catalog',
  'free',
  'pilot-ended',
  'mixed',
  'product-ended',
  'removal-election',
  'sync-service',
  'listing-hidden',
  'member',
  'legal-required',
  'legal-required-member',
  'legal-optional-terms',
  'legal-optional-managed',
  'legal-accepted',
  'suspended',
];

/** `?fixture=<key>` picks the preset on first paint, so an e2e or the design
 *  detector (which reads only the first render) can land on it by URL. */
function fixtureFrom(value: string | null): FixtureKey {
  return FIXTURE_KEYS.includes(value as FixtureKey) ? (value as FixtureKey) : 'verified';
}

/** AECI-1424: the far-term vendor from a member seat. */
const MEMBER_SEAT_FIXTURE: VendorMeResponse = { ...VENDOR_ME_FIXTURE, seat_owner: false };

/**
 * AECI-2083: AECi hid the company from the public site, and with it every product (a
 * company hide covers every product it joins, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6). The
 * overview carries the company banner and every product tab the product banner. No
 * other fixture sets `hidden`.
 */
const LISTING_HIDE: VendorListingHidden = {
  at: '2026-11-02T14:30:00.000Z',
  kind: 'complaint_under_review',
  reason:
    'A rights holder says the logo on this listing is theirs. We hide a listing while we check a complaint like this.',
};
const LISTING_HIDDEN_FIXTURE: VendorMeResponse = {
  ...VENDOR_ME_FIXTURE,
  vendor: { ...VENDOR_ME_FIXTURE.vendor, hidden: LISTING_HIDE },
  products: VENDOR_ME_FIXTURE.products.map((p) => ({ ...p, hidden: LISTING_HIDE })),
};

/** A single-seat roster for the no-access/new-vendor fixture. */
const SINGLE_SEAT_FIXTURE: readonly VendorSeat[] = [
  {
    user_id: '00000000-0000-4000-8000-0000000052c1',
    display_name: 'Sam Okafor',
    email: 'sam@northwind.example.com',
    banned: false,
    created_at: '2026-07-10T12:00:00.000Z',
    is_self: true,
    owner: true,
  },
];

/**
 * Dev-only preview for the AECI-522 vendor dashboard. It first rendered two
 * information-architecture concepts side by side so the PO could choose one (the
 * `unified-home-preview` precedent, AECI-270). The PO chose the tabbed shell, and
 * the unused single-page concept was deleted by AECI-1809 (ruled 2026-11-24), so it
 * renders the shipped shell (`vendor-dashboard-tabbed.ts`) alone.
 *
 * The toggle swaps the ENTITLEMENT STATE (AECI-614 /
 * `docs/STAGE_2_PAID_TIERS_SPEC.md` §8), which is what the plan panel and the
 * read-only forms are reviewed against. All four states are here — active with a
 * far term, active and expiring soon, downgraded after a revoke, and never
 * active — because §8 asks specifically for the DOWNGRADED state to get sign-off
 * before the gated route is wired: it is the panel a customer AECi wants back
 * will read.
 *
 * The real dashboard components are used verbatim — only the {@link VendorApi} is
 * shadowed with a fixture-backed fake ({@link PreviewVendorApi}) so edits are
 * exercisable without a session. Route: `/preview/vendor-dashboard`,
 * production-blocked by `isPreviewPath`. Don't link to it from product navigation.
 *
 * {@link VendorPortalStore} (AECI-628) is provided HERE, alongside the API
 * shadow, for the same reason: the store is deliberately not `providedIn: 'root'`,
 * so declaring it on this element is what makes it resolve `PreviewVendorApi`
 * instead of the real client. Providing it any higher would send the preview's
 * section reads at the live API. This component is the preview's surface owner,
 * so it seeds the store the way `VendorPage` seeds it on the real route.
 */
@Component({
  selector: 'app-vendor-dashboard-preview',
  imports: [VendorDashboardTabbed, VendorSuspendedNotice],
  providers: [
    PreviewVendorApi,
    { provide: VendorApi, useExisting: PreviewVendorApi },
    VendorPortalStore,
    // AECI-1677: the acceptance screen's state, seeded per fixture below.
    VendorLegalAcceptanceState,
    // AECI-1011: `?create=open` renders the "Add an integration" form open on first
    // paint, so the design detector (which reads only the first render) sees it. Use
    // it on a child route, e.g. `products/summit-model-coordination/integrations`:
    // the bare `/preview/vendor-dashboard` redirects and drops the query.
    {
      provide: VENDOR_CREATE_FORM_START_OPEN,
      useFactory: () => inject(ActivatedRoute).snapshot.queryParamMap.get('create') === 'open',
    },
    // AECI-1090: `?edit=<integration id>` renders that card's owner edit form open on
    // first paint, for the same reason. The claimed connector-delivered row is
    // `00000000-0000-4000-8000-00000000531b`, under summit-model-coordination.
    {
      provide: VENDOR_EDIT_FORM_START_OPEN,
      useFactory: () => inject(ActivatedRoute).snapshot.queryParamMap.get('edit'),
    },
    // AECI-1091: `?retire=<integration id>` renders that owned row's retire
    // confirmation open on first paint. The claimed evidenced pair is
    // `00000000-0000-4000-8000-00000000531a`, under summit-model-coordination.
    {
      provide: VENDOR_RETIRE_CONFIRM_START_OPEN,
      useFactory: () => inject(ActivatedRoute).snapshot.queryParamMap.get('retire'),
    },
    // AECI-2453: `?move=<integration id>` opens the "Change product" wizard on that
    // row's page once it renders. The claimed Sync Service pair is
    // `00000000-0000-4000-8000-000000005263` under summit-sync (`?fixture=sync-service`).
    {
      provide: VENDOR_MOVE_WIZARD_START_OPEN,
      useFactory: () => {
        const route = inject(ActivatedRoute);
        let leaf = route.snapshot;
        while (leaf.firstChild) leaf = leaf.firstChild;
        return leaf.queryParamMap.get('move');
      },
    },
  ],
  template: `
    <!-- Dev-only concept switcher. Not part of the surface under review. -->
    <div
      class="sticky top-0 z-40 border-b border-(--border-default) bg-(--surface-sunken)"
      role="region"
      aria-label="Concept switcher (dev only)"
    >
      <div class="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-6 py-3 md:px-8">
        <div class="flex flex-wrap items-center gap-2">
          <span class="aec-overline text-(--text-secondary)">AECI-614 entitlement state</span>
          @for (f of fixtures; track f.key) {
            <button
              type="button"
              [class]="tabClass(fixture() === f.key)"
              [attr.aria-pressed]="fixture() === f.key"
              (click)="fixture.set(f.key)"
            >
              {{ f.label }}
            </button>
          }
        </div>
      </div>
    </div>

    <div class="bg-(--surface-base)">
      @if (fixture() === 'suspended') {
        <aec-vendor-suspended-notice [vendorName]="activeMe().vendor.company_name" />
      } @else {
        <aec-vendor-dashboard-tabbed [me]="activeMe()" />
      }
    </div>
  `,
})
export class VendorDashboardPreview {
  private readonly previewApi = inject(PreviewVendorApi);
  private readonly store = inject(VendorPortalStore);
  private readonly legal = inject(VendorLegalAcceptanceState);

  protected readonly fixture = signal<FixtureKey>(
    fixtureFrom(inject(ActivatedRoute).snapshot.queryParamMap.get('fixture')),
  );

  /** The four §8 entitlement states, in the order a vendor would meet them. */
  protected readonly fixtures: ReadonlyArray<{ key: FixtureKey; label: string }> = [
    { key: 'verified', label: 'Active · far term' },
    { key: 'expiring', label: 'Active · expiring soon' },
    { key: 'downgraded', label: 'Downgraded · revoked' },
    { key: 'unverified', label: 'No access · new' },
    // AECI-724: the §8.9 connector seat. No entitlement row, like the one above,
    // and a different panel on purpose: it is never sold the access that one offers.
    // AECI-1083: open Products → Agave → Catalogue. This preset's catalogue is
    // vendor-managed, so every match has Edit.
    { key: 'connector-seat', label: 'Catalogue seat · connector' },
    // AECI-1083: the same seat on a catalogue the AECi team still maintains. Since
    // AECI-2206 that product has no Catalog tab, and a typed …/catalogue URL shows the
    // notice. Its plan panel is `unavailable`. Same product slug, so the URL carries over.
    { key: 'connector-seat-review', label: 'Connector · AECi-managed catalog' },
    // Not an entitlement state: a catalog big enough to show how the product
    // list page (§6.11) reads at length. Two products cannot.
    { key: 'large-catalog', label: 'Active · 20 products' },
    // AECI-1218 (STAGE_2_PAID_TIERS_SPEC.md section 13): the Free plan states.
    // Free never had a plan (no banner). Pilot ended is a revoked row with
    // ended_at set (the banner). Mixed is 12 products, 5 Managed and 7 Free,
    // which only per-product plans can produce: the server copies one block today.
    { key: 'free', label: 'Free · never had a plan' },
    { key: 'pilot-ended', label: 'Free · pilot ended' },
    { key: 'mixed', label: 'Mixed · 12 products' },
    // AECI-1408: the second product's license lapsed (the product-ended banner on
    // its pages), and the primary's end day passed before the daily job ran.
    { key: 'product-ended', label: 'Mixed · one product ended' },
    // AECI-1618: Managed ended 20 days ago, so an owner seat's removal election is open
    // on each product's overview.
    { key: 'removal-election', label: 'Free · removal election open' },
    // AECI-2045: a Sync Service product with no catalogue (Products, Summit Sync): owned
    // pairs with their own pages, and two pairs under another owner to ask about. The QA
    // pass added a hybrid Sync Service (Summit Field Link), a pair Trimble removed, a data
    // flow report in the owner's inbox, and Rivet Sync's pair on Summit Model
    // Coordination with the endpoint vendor's three actions (preview-sync-fixtures.ts).
    { key: 'sync-service', label: 'Free · Sync Service' },
    // AECI-2083: the listing-hidden banner (section 11d.6). AECi hid the company and its
    // products, so the overview and every product tab carry the banner.
    { key: 'listing-hidden', label: 'Active · hidden by AECi' },
    // AECI-1424: the far-term vendor seen from a member seat (seat_owner false), so
    // the owner-only surfaces (Add a product, proposal decisions) show their member state.
    { key: 'member', label: 'Active · member seat' },
    // AECI-1677 (STAGE_2_VENDOR_PORTAL_SPEC.md section 6.24): the acceptance screen.
    { key: 'legal-required', label: 'Terms · must accept (owner)' },
    { key: 'legal-required-member', label: 'Terms · must accept (member)' },
    { key: 'legal-optional-terms', label: 'Terms · may accept' },
    { key: 'legal-optional-managed', label: 'Managed plan · may accept' },
    { key: 'legal-accepted', label: 'Terms · just accepted' },
    // AECI-1809: the account-status screen a suspended vendor's seats see in place of
    // the portal (AECI-1623). `VendorPage` renders it; the preview renders it here.
    { key: 'suspended', label: 'Suspended · account status' },
  ];

  /**
   * AECI-1237: `?locked=1` adds AECi field locks to the company (phone number) and to
   * the first product (website, and since AECI-1382 its categories), so the locked
   * rendering of the profile and product forms and the Categories tab can be reviewed
   * and axe-scanned. Any fixture.
   */
  private readonly locked = inject(ActivatedRoute).snapshot.queryParamMap.get('locked') === '1';

  protected readonly activeMe = computed(() => {
    const me = this.fixtureMe();
    if (!this.locked) return me;
    const lock = (field: string) => ({
      field,
      reason: 'The value on file reaches a different company. We checked the company register.',
      set_at: '2026-10-04T00:00:00.000Z',
    });
    return {
      ...me,
      vendor: { ...me.vendor, locked_fields: [lock('phone_number')] },
      products: me.products.map((p, i) =>
        i === 0 ? { ...p, locked_fields: [lock('website'), lock('category_slugs')] } : p,
      ),
    };
  });

  private readonly fixtureMe = computed(() => {
    switch (this.fixture()) {
      case 'expiring':
        return VENDOR_ME_EXPIRING_FIXTURE;
      case 'downgraded':
        return VENDOR_ME_DOWNGRADED_FIXTURE;
      case 'large-catalog':
        return VENDOR_ME_LARGE_CATALOG_FIXTURE;
      case 'unverified':
        return VENDOR_ME_UNVERIFIED_FIXTURE;
      case 'connector-seat':
        return VENDOR_ME_CONNECTOR_SEAT_FIXTURE;
      case 'connector-seat-review':
        return VENDOR_ME_CONNECTOR_SEAT_REVIEW_FIXTURE;
      case 'free':
        return VENDOR_ME_FREE_FIXTURE;
      case 'pilot-ended':
        return VENDOR_ME_PILOT_ENDED_FIXTURE;
      case 'mixed':
        return VENDOR_ME_MIXED_FIXTURE;
      case 'product-ended':
        return VENDOR_ME_PRODUCT_ENDED_FIXTURE;
      case 'removal-election':
        return VENDOR_ME_REMOVAL_ELECTION_FIXTURE;
      case 'sync-service':
        // AECI-2045 QA: plus a hybrid Sync Service (Summit Field Link).
        return PREVIEW_SYNC_ME;
      case 'listing-hidden':
        return LISTING_HIDDEN_FIXTURE;
      case 'member':
      case 'legal-required-member':
        return MEMBER_SEAT_FIXTURE;
      default:
        return VENDOR_ME_FIXTURE;
    }
  });

  /** Which checklist steps the fixture starts with done (AECI-1218). */
  private readonly activeChecklist = computed<ChecklistFixtureState>(() => {
    switch (this.fixture()) {
      case 'verified':
      case 'member':
      case 'listing-hidden':
      case 'expiring':
      case 'large-catalog':
      case 'product-ended':
        return CHECKLIST_MANAGED_STATE;
      case 'pilot-ended':
      case 'removal-election':
      case 'downgraded':
        return CHECKLIST_PILOT_ENDED_STATE;
      case 'mixed':
        return CHECKLIST_MIXED_STATE;
      default:
        return NOTHING_CHECKED;
    }
  });

  /** The downgraded vendor keeps its seats: clearing an entitlement does not
   *  revoke them (§5.2), and the preview has to show that it doesn't. */
  /** AECI-1677: the acceptance screen's state per fixture. Every other fixture has
   *  nothing pending, as every vendor does today. */
  private readonly activeLegal = computed(() => {
    switch (this.fixture()) {
      case 'legal-required':
        return LEGAL_REQUIRED_OWNER_FIXTURE;
      case 'legal-required-member':
        return LEGAL_REQUIRED_MEMBER_FIXTURE;
      case 'legal-optional-terms':
        return LEGAL_OPTIONAL_TERMS_FIXTURE;
      case 'legal-optional-managed':
        return LEGAL_OPTIONAL_MANAGED_FIXTURE;
      default:
        return LEGAL_NOTHING_PENDING_FIXTURE;
    }
  });

  private readonly activeSeats = computed(() =>
    this.fixture() === 'unverified' ||
    this.fixture() === 'connector-seat' ||
    this.fixture() === 'connector-seat-review'
      ? SINGLE_SEAT_FIXTURE
      : VENDOR_SEATS_FIXTURE,
  );

  constructor() {
    // AECI-1677: optional prompts wait for the session's dismissals, read in the browser.
    afterNextRender(() => this.legal.loadDismissed());
    // Keep the fixture-backed fake pointed at whichever fixture is on screen, so
    // the seat roster + product saves operate on matching data.
    //
    // Both fixtures get the SAME integrations surface, deliberately. `GET
    // /api/vendor/integrations` is ownership-gated but not account-access-gated, so a
    // vendor without active access really does see its full attestable surface — and the
    // read-only rendering of it is the thing this toggle exists to review. (The
    // empty-surface state has no verification dimension and is covered by
    // `vendor-integrations-section.component.spec.ts` instead.)
    //
    // Seeding the store in the SAME effect keeps the two in step: the sections
    // read `me` from the store, the fake answers the section reads, and toggling
    // a fixture has to move both or the panel and the roster would disagree.
    effect(() => {
      const me = this.activeMe();
      const seats = this.activeSeats();
      const checklist = this.activeChecklist();
      const legal = this.activeLegal();
      const justAccepted = this.fixture() === 'legal-accepted';
      untracked(() => {
        this.previewApi.setLegalFixture(legal);
        this.legal.seed(legal);
        this.legal.clearConfirmation();
        if (justAccepted) {
          // The state just before: a blocked owner, so the confirmation says it opened.
          this.legal.seed(LEGAL_REQUIRED_OWNER_FIXTURE);
          this.legal.accepted({
            document: 'vendor_terms',
            version: '1.3',
            accepted_at: '2026-12-16T15:04:00.000Z',
            state: LEGAL_NOTHING_PENDING_FIXTURE,
          });
        }
        this.previewApi.setFixture(
          me,
          seats,
          this.fixture() === 'sync-service' ? PREVIEW_SYNC_INTEGRATIONS : undefined,
          checklist,
          this.fixture() === 'sync-service',
        );
        this.store.seed(me);
        // A new fixture is a different vendor: re-read any checklist on screen.
        void this.store.refreshChecklists();
      });
    });
  }

  protected tabClass(active: boolean): string {
    const base =
      'rounded-(--radius-sm) border px-3 py-1.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)';
    return active
      ? `${base} border-(--accent-primary) text-(--accent-primary)`
      : `${base} border-(--border-default) text-(--text-secondary) hover:text-(--text-primary)`;
  }
}
