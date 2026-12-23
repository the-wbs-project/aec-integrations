import { AdminFieldCorrections } from './admin-field-corrections';
import { AdminFlowCorrections } from './admin-flow-corrections';
import { AdminFieldHides } from './admin-field-hides';
import { AdminLogoEditor } from './admin-logo-editor/admin-logo-editor';
import { DOCUMENT, DatePipe } from '@angular/common';
import {
  Component,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  BrnDialog,
  BrnDialogClose,
  BrnDialogContent,
  BrnDialogTitle,
} from '@spartan-ng/brain/dialog';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import type {
  AdminAuditRow,
  AdminReturnRecordsResponse,
  AdminVendorAuditScope,
  AdminVendorBillingResponse,
  AdminVendorDetail,
  AdminVendorProductRow,
  AdminVendorSeatRow,
} from '@aeci/shared';
import { ADMIN_REASON_MAX } from '@aeci/shared';

import { LogoOrInitial } from '../../shared/logo-or-initial/logo-or-initial';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { AdminBreadcrumbStore } from '../admin-breadcrumb.store';
import { ADMIN_DETAIL_FALLBACK_LABELS } from '../admin-nav';
import { AuditTrail } from '../audit/audit-trail';
import { BanTermLicensesControl } from './ban-term-licenses-control';
import { GrantLicensesControl } from './grant-licenses-control';
import { AdminVendorsApi } from './admin-vendors-api';
import { BillingEmailControl } from './billing-email-control';
import { LegalNameControl } from './legal-name-control';
import { BillingLicensesTable } from './billing-licenses-table';
import { LicenseBulkActions } from './license-bulk-actions';
import { LicenseRowActions } from './license-row-actions';
import { LicenseGrantActions } from './license-grant-actions';
import { ProvisionSeatControl } from './provision-seat-control';
import { ReturnRecordsControl } from './return-records-control';
import { ClaimOffersPanel } from './claim-offers-panel';
import { VendorIntegrationsPanel } from './vendor-integrations-panel';
import { AdminVendorInsights } from './admin-vendor-insights';
import { VendorListingVisibility } from './vendor-listing-visibility';
import { VendorProductsTable } from './vendor-products-table';
import { VendorSuspensionSection } from './vendor-suspension-section';
import { productRolesLabel } from '../product-roles/product-roles-label';
import { seatEmailText, seatLabel } from '../seat-label';
import { ownedIntegrationsLabel } from '../product-roles/owned-integrations-label';
import { AecButton } from '../../shared/button/button';
import { Chip, type ConsoleChipTone } from '../../shared/chip/chip';
import { AecIcon } from '../../shared/icon/icon';
import { CONSOLE_FILTER } from '../console/console-filter';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { adminStatusTone, type AdminStatusKey } from '../console/status-tones';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';
import { AdminDangerAction } from '../console/danger-action';
import { queueFocusAfterRemoval } from '../reviews/queue-focus';
import {
  VENDOR_INLINE_LINK_CLASS,
  VENDOR_PANEL_CLASS,
  VENDOR_PANEL_STACK_CLASS,
} from './vendor-console-classes';
import { STANDALONE_LINK_CLASS } from '../../vendor/components/vendor-docs-link';
import {
  CONSOLE_FACTS_CLASS,
  CONSOLE_FACT_VALUE_CLASS,
  CONSOLE_FAILED_TEXT_CLASS,
  CONSOLE_LOAD_FAILED_CLASS,
  CONSOLE_STATUS_LINE_CLASS,
} from '../console/console-detail';

const AUDIT_PAGE_SIZE = 25;
const PRODUCTS_PAGE_SIZE = 25;

/** The six tabs, and the `?tab=` values that address them. `vendor` is the
 *  default and is written as the ABSENT value, so `/admin/vendors/:id` and
 *  `/admin/vendors/:id?tab=vendor` are the same page with one canonical URL. */
export type AdminVendorTab =
  | 'vendor'
  | 'billing'
  | 'products'
  | 'integrations'
  | 'insights'
  | 'audit';

const ADMIN_VENDOR_TABS: readonly AdminVendorTab[] = [
  'vendor',
  'billing',
  'products',
  'integrations',
  'insights',
  'audit',
];

/**
 * `/admin/vendors/:id` — the operator's vendor page (AECI-652 /
 * `STAGE_2_PAID_TIERS_SPEC.md` §5.6), rendered in the `AdminShell` layout outlet.
 *
 * ── SIX TABS, ONE COMPONENT, ONE ROUTE ──────────────────────────────────────
 * The screen is a horizontal tab row — **Vendor** (basics, field corrections,
 * seats), **Billing** (AECI-1372: the account, its licenses, the grant),
 * **Products**, **Integrations**, **Insights** (AECI-941: the vendor's Performance
 * page in operator mode, `AdminVendorInsights`, lazy-loaded with `@defer`),
 * **Audit trail** — over one panel. Licenses are
 * the plan (AECI-1375 retired the entitlement set/renew/clear screen and the
 * plan price override), so the Vendor tab carries one line pointing at Billing.
 * Products and the trail are the two blocks that are long, separately paginated,
 * and scanned rather than read alongside the rest.
 *
 * It is still one component and one route. The tab lives in `?tab=`, not in a
 * child route: a child route per tab would cost two more lazy components and two
 * more resolvers to move nothing but a signal, while a query param keeps the tab
 * linkable, bookmarkable and Back-navigable — the thing an in-page `@switch`
 * silently gives up (the vendor portal learned that the expensive way, see
 * `vendor-dashboard-tabbed.ts`). The default tab is the ABSENT value, so the
 * bare URL stays canonical.
 *
 * Each tab fetches ONCE, lazily, on first visit — a reader who never opens
 * Products never pays for it — and the fetch is browser-only, like the rest of
 * the page. Section headings are `h3` — the shell owns the only `h1` and this
 * screen owns the only `h2`.
 *
 * ── THE PAGE OWNS THE LIVE REGION ────────────────────────────────────────────
 * There is exactly one `role="status"` on this page, at the top, and the child
 * controls (seat provisioning, field corrections, the license actions) feed it
 * through their `announce` outputs rather than rendering their own.
 *
 * ── WHAT THIS SCREEN DELIBERATELY CANNOT DO ──────────────────────────────────
 * **Ban a person.** Ban/unban lives on `/admin/users/:id` (AECI-524 owns the
 * policy; AECI-692 built the surface) and each seat row links there. Revoking a
 * seat and banning its holder are different actions with different blast radii —
 * a revoke un-grants one vendor's access, a ban locks the human out everywhere —
 * and putting them side-by-side as peer buttons would invite the wrong one.
 *
 * **Edit the catalog record.** There is no admin vendor-edit endpoint, which is
 * also why this page does not close the §5.4 lockout. Catalog data still flows
 * from the review app through `POST /api/promote`.
 *
 * ── IT CAN NOW ADD A SEAT (AECI-740) ─────────────────────────────────────────
 * `ProvisionSeatControl` sits above the roster, and it is the only surface in the
 * product that writes `profiles.role = 'vendor_admin'` STANDALONE — the claim
 * queue's Grant writes it too, and so does redeeming an owner's seat invite, but
 * both need a claim or an invite behind them. It exists because
 * `STAGE_2_SPEC.md` §8.9 gives a pure connector vendor a catalogue-maintenance
 * seat and NOT a Managed plan. A seat is a login, not a license: provisioning one
 * grants no license. It belongs here rather than on `/admin/claims/:id` or
 * `/admin/users/:id` for the reason the revoke does: this is the only screen
 * showing the blast radius (the other seats) that makes the decision safe.
 *
 * ── THE AUDIT TRAIL LIVES IN A SHARED COMPONENT (AECI-694) ───────────────
 * `<aec-audit-trail>` owns the table, the collapsed diffs and the paginator.
 * What stays here is the fetching and the SCOPE control, because scope is
 * vendor-specific (four OR'd disjuncts server-side, over this vendor's rows, its
 * requests, its metadata references and its seat roster) and a future
 * user-scoped or product-scoped trail would need a different one, or none.
 */
@Component({
  selector: 'aec-vendor-detail',
  imports: [
    AdminDangerAction,
    AdminDialogBody,
    AdminFormDialog,
    AecButton,
    AecIcon,
    Chip,
    AdminLogoEditor,
    AdminFieldCorrections,
    AdminFlowCorrections,
    AdminFieldHides,
    RouterLink,
    AuditTrail,
    BanTermLicensesControl,
    GrantLicensesControl,
    BillingEmailControl,
    LegalNameControl,
    BillingLicensesTable,
    LicenseRowActions,
    LicenseGrantActions,
    LicenseBulkActions,
    ProvisionSeatControl,
    ReturnRecordsControl,
    ClaimOffersPanel,
    VendorProductsTable,
    VendorIntegrationsPanel,
    AdminVendorInsights,
    VendorListingVisibility,
    VendorSuspensionSection,
    NewTabIcon,
    LogoOrInitial,
    BrnDialog,
    BrnDialogClose,
    BrnDialogContent,
    BrnDialogTitle,
    DatePipe,
  ],
  templateUrl: './vendor-detail.html',
})
export class VendorDetail {
  /** The logo editor's dialog. Editing a logo is rare, so it sits behind the
   *  pencil on the Basics logo rather than leading the Vendor tab. */
  private readonly logoDialog = viewChild(BrnDialog);

  // AECI-2112: the console recipe (mock-up 14 "detail"): flat panels, the table,
  // the Label role for facts, the segmented filter and the shared field classes.
  protected readonly t = CONSOLE_TABLE;
  protected readonly f = CONSOLE_FILTER;
  protected readonly panelClass = VENDOR_PANEL_CLASS;
  protected readonly panelStackClass = VENDOR_PANEL_STACK_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly factsClass = CONSOLE_FACTS_CLASS;
  protected readonly factValueClass = CONSOLE_FACT_VALUE_CLASS;
  protected readonly standaloneLinkClass = STANDALONE_LINK_CLASS;
  protected readonly inlineLinkClass = VENDOR_INLINE_LINK_CLASS;
  protected readonly statusLineClass = CONSOLE_STATUS_LINE_CLASS;
  protected readonly loadFailedClass = CONSOLE_LOAD_FAILED_CLASS;
  protected readonly failedTextClass = CONSOLE_FAILED_TEXT_CLASS;

  /** A console chip tone, by the console's word for the status. */
  protected tone(key: AdminStatusKey): ConsoleChipTone {
    return adminStatusTone(key);
  }

  /** The dialog's own live region. While the modal is open the CDK sets
   *  `aria-hidden` on the app root, which silences the page's `liveMessage`, so
   *  upload status has to be announced from inside the dialog. */
  protected readonly logoDialogMessage = signal('');

  /** Set by a successful save; the dialog's `(closed)` hands the confirmation to
   *  the page's live region once the app root is no longer `aria-hidden`. */
  private logoSavedPending = false;

  /** Called from the pencil's click handler only (NG0602: `open()` creates an effect). */
  /** The dialog's editor is saving: its Close button waits, as Escape does inside
   *  the editor (AECI-2112), so the save's confirmation is never dropped. */
  protected readonly logoSaving = signal(false);

  protected openLogoDialog(): void {
    this.logoSaving.set(false);
    this.logoDialogMessage.set('');
    this.logoSavedPending = false;
    this.logoDialog()?.open();
  }

  protected onVendorLogoSaved(logoUrl: string | null): void {
    this.vendor.update((v) => (v ? { ...v, logo_url: logoUrl } : v));
    this.logoSavedPending = true;
    this.logoDialog()?.close();
  }

  /** The editor emits `logoSaved` before its "Logo saved." announcement, so the
   *  confirmation arrives here while the dialog is closing and is read on close. */
  protected onLogoDialogClosed(): void {
    if (this.logoSavedPending) this.liveMessage.set(this.logoDialogMessage());
    this.logoSavedPending = false;
    this.logoDialogMessage.set('');
  }
  private readonly api = inject(AdminVendorsApi);
  private readonly route = inject(ActivatedRoute);
  private readonly breadcrumbs = inject(AdminBreadcrumbStore);

  /** The live param map, not the snapshot (AECI-2131): a move from one vendor's
   *  page to another re-uses this component instance, so a snapshot read would keep
   *  showing, and acting on, the first vendor. */
  protected readonly vendorId = toSignal(this.route.paramMap.pipe(map((p) => p.get('id') ?? '')), {
    initialValue: this.route.snapshot.paramMap.get('id') ?? '',
  });

  /** The id the page last loaded for, so the load effect can tell its first run
   *  (load once, as before) from a move to another vendor (reset, then load). */
  private loadedVendorId: string | null = null;
  /** AECI-1948: the first render of the vendor has landed the URL's `#section`. */
  private fragmentHandled = false;

  // ── Tabs ───────────────────────────────────────────────────────────────────

  /** The live query map, not the snapshot: switching tabs re-uses this component
   *  instance, so a snapshot read would freeze the page on whichever tab it was
   *  entered from. */
  private readonly queryParams = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });

  /** An unrecognised `?tab=` falls back to `vendor` rather than rendering an
   *  empty panel — a hand-edited or stale URL must still show the vendor. */
  protected readonly tab = computed<AdminVendorTab>(() => {
    const raw = this.queryParams().get('tab');
    return (ADMIN_VENDOR_TABS as readonly string[]).includes(raw ?? '')
      ? (raw as AdminVendorTab)
      : 'vendor';
  });

  protected readonly tabs: ReadonlyArray<{ key: AdminVendorTab; label: string }> = [
    { key: 'vendor', label: $localize`:@@admin.vendors.tab.vendor:Vendor` },
    // AECI-1372: the billing account, its licenses and the grant control.
    { key: 'billing', label: $localize`:@@admin.vendors.tab.billing:Billing` },
    { key: 'products', label: $localize`:@@admin.vendors.tab.products:Products` },
    // AECI-1046: the vendor-held integrations it owns, and the admin retire/restore.
    { key: 'integrations', label: $localize`:@@admin.vendors.tab.integrations:Integrations` },
    { key: 'insights', label: $localize`:@@admin.vendors.tab.insights:Insights` },
    { key: 'audit', label: $localize`:@@admin.vendors.tab.audit:Audit trail` },
  ];

  /** `undefined` clears the param, which is what keeps the default tab's URL
   *  the bare one. */
  protected tabQueryParams(tab: AdminVendorTab): { tab: string | undefined } {
    return { tab: tab === 'vendor' ? undefined : tab };
  }

  /** What the heading says until the fetch resolves — the SAME word the shell's
   *  breadcrumb shows for this section, from the one place it is defined. */
  protected readonly fallbackHeading = ADMIN_DETAIL_FALLBACK_LABELS['vendors'] ?? '';

  protected readonly vendor = signal<AdminVendorDetail | null>(null);
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  /** AECI-2001: the quiet refetch after a provision failed, so the seat roster on
   *  screen may be missing the new seat. The Seats section says so, with a retry. */
  protected readonly vendorRefreshFailed = signal(false);
  protected readonly notFound = signal(false);
  protected readonly liveMessage = signal('');

  /** Id of the seat whose revoke is in flight. A revoke is irreversible from this
   *  screen (only a fresh grant restores it), so it asks first, in a dialog. */
  protected readonly revokePendingId = signal<string | null>(null);
  /** The seat the Remove seat dialog shows. Kept until `(closed)`, so the dialog's body
   *  does not vanish while it closes (AECI-2549). */
  protected readonly revokeSeat = signal<AdminVendorSeatRow | null>(null);
  protected readonly revokeFailedMessage = signal('');
  /** AECI-1159: AECi's own note on the revoke. Never shown to a vendor. */
  protected readonly revokeInternalNote = signal('');
  protected readonly reasonMax = ADMIN_REASON_MAX;
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly refocus = injectRefocus();
  private readonly seatDialog = viewChild(AdminFormDialog);
  /** Where focus goes once the seat dialog has closed: the removed row's opener is gone. */
  private seatRefocusIds: readonly string[] = [];

  protected readonly seatDialogTitle = $localize`:@@admin.vendors.detail.seats.dialogTitle:Remove this seat`;
  protected readonly seatDialogSubtitle = computed(() => {
    const seat = this.revokeSeat();
    return seat ? this.seatName(seat) : null;
  });
  protected readonly seatDialogDetail = computed(() => {
    const seat = this.revokeSeat();
    return seat && this.seatHasName(seat) ? this.seatEmail(seat) : null;
  });
  /** The danger form's words. Each keeps the message id the inline form had. */
  protected readonly seatRevokeText = {
    opener: $localize`:@@admin.vendors.detail.seats.remove:Remove seat`,
    confirm: $localize`:@@admin.vendors.detail.seats.confirm:Confirm removal`,
    busy: $localize`:@@admin.vendors.detail.seats.working:Working…`,
    warning: $localize`:@@admin.vendors.detail.seats.confirmCopy:Remove this seat? They lose portal access immediately and keep their AECi account. Only a fresh grant restores it. There is no undo on this screen.`,
    reasonLabel: $localize`:@@admin.vendors.detail.seats.reason.vendorLabel:Reason shown to the vendor (required)`,
    reasonHelp: $localize`:@@admin.vendors.detail.seats.reason.vendorHelp:The vendor's other seats read this in their portal messages. If this is the last seat, nobody is told. It is recorded in the audit trail with your name.`,
    reasonRequired: $localize`:@@admin.vendors.detail.seats.reason.vendorRequired:Enter a reason for the vendor. Its other seats read it in their portal messages.`,
    noteLabel: $localize`:@@admin.vendors.detail.seats.note.label:Internal note (optional, never shown to the vendor)`,
    cancel: $localize`:@@admin.vendors.detail.seats.cancel:Cancel`,
  };

  // ── Products ───────────────────────────────────────────────────────────────
  protected readonly productRows = signal<readonly AdminVendorProductRow[]>([]);
  protected readonly productTotal = signal(0);
  protected readonly productPage = signal(1);
  protected readonly productPerPage = PRODUCTS_PAGE_SIZE;
  protected readonly productsLoading = signal(true);
  protected readonly productsFailed = signal(false);
  /** Whether the Products tab has ever fetched. Guards the lazy first load so a
   *  tab switch back and forth does not refetch, and so an operator who never
   *  opens the tab never issues the request. */
  private productsRequested = false;

  // ── Billing (AECI-1372) ────────────────────────────────────────────────────
  protected readonly billing = signal<AdminVendorBillingResponse | null>(null);
  protected readonly billingLoading = signal(true);
  protected readonly billingFailed = signal(false);
  /** Whether the Billing tab has ever fetched. The same lazy guard as Products. */
  private billingRequested = false;

  // ── Insights (AECI-941) ────────────────────────────────────────────────────
  /** Whether the Insights tab has ever opened. Once it has, the report stays mounted
   *  (hidden on other tabs), so a tab switch does not refetch it. */
  protected readonly insightsOpened = signal(false);

  // ── Audit ──────────────────────────────────────────────────────────────────
  protected readonly auditRows = signal<readonly AdminAuditRow[]>([]);
  protected readonly auditTotal = signal(0);
  protected readonly auditPage = signal(1);
  protected readonly auditPerPage = AUDIT_PAGE_SIZE;
  protected readonly auditScope = signal<AdminVendorAuditScope>('all');
  protected readonly auditLoading = signal(true);
  protected readonly auditFailed = signal(false);
  protected readonly auditEmailsAvailable = signal(true);

  protected readonly scopeOptions: ReadonlyArray<{ key: AdminVendorAuditScope; label: string }> = [
    { key: 'all', label: $localize`:@@admin.vendors.audit.scope.all:Everything` },
    { key: 'entity', label: $localize`:@@admin.vendors.audit.scope.entity:Done to this vendor` },
    { key: 'actor', label: $localize`:@@admin.vendors.audit.scope.actor:Done by its people` },
  ];

  protected readonly seats = computed<readonly AdminVendorSeatRow[]>(
    () => this.vendor()?.seats ?? [],
  );
  /** `null` seats means the roster query itself degraded — distinct from `[]`,
   *  which means the vendor genuinely has no seats. */
  protected readonly seatsUnavailable = computed(() => this.vendor()?.seats === null);
  /** Any seat at all, banned ones included: the return to AECi is refused while one
   *  remains (AECI-1415). `null` when the roster could not be read. */
  protected readonly hasAnySeat = computed<boolean | null>(() => {
    const seats = this.vendor()?.seats;
    return seats == null ? null : seats.length > 0;
  });

  /** An unbanned `vendor_admin` seat: the ban-term grant (AECI-1589) needs one, or the
   *  API answers `409 VENDOR_STILL_BANNED`. `null` when the roster could not be read. */
  protected readonly hasUnbannedSeat = computed<boolean | null>(() => {
    const seats = this.vendor()?.seats;
    return seats == null ? null : seats.some((s) => s.role === 'vendor_admin' && !s.banned);
  });

  /** The §5.2 payer test as one readable line — shared with `/admin/claims`. */
  protected readonly roleBreakdownLabel = productRolesLabel;
  /** The §5.2 step 1a owner signal (AECI-1041), shared with `/admin/claims`. */
  protected readonly ownedLabel = ownedIntegrationsLabel;

  /** Flipped once the browser has rendered. Every fetch on this page is
   *  browser-only (the shell's resolver is the SSR gate), and the tab-driven
   *  effect below must not fire during SSR. */
  private readonly hydrated = signal(false);

  constructor() {
    afterNextRender(() => this.hydrated.set(true));

    // The page's loads, keyed on the route id (AECI-2131). On a move to another
    // vendor every per-vendor field resets first, and the open tab reloads here
    // because its lazy effect below only re-fires when the tab changes.
    effect(() => {
      const id = this.vendorId();
      if (!this.hydrated()) return;
      untracked(() => {
        const moved = this.loadedVendorId !== null && this.loadedVendorId !== id;
        this.loadedVendorId = id;
        if (moved) this.resetVendorState();
        void this.load();
        void this.loadAudit();
        if (!moved) return;
        if (this.tab() === 'products') void this.loadProducts();
        else if (this.tab() === 'billing') void this.loadBilling();
      });
    });

    // Lazy per-tab loads. The audit trail is fetched up front because the page
    // reloads it after every write (a license change, a seat revoke) and
    // therefore has to hold it regardless of which tab is open; Products has no
    // such coupling, so it waits until someone asks for it.
    effect(() => {
      if (this.hydrated() && this.tab() === 'products' && !this.productsRequested) {
        void this.loadProducts();
      }
    });
    effect(() => {
      if (this.hydrated() && this.tab() === 'billing' && !this.billingRequested) {
        void this.loadBilling();
      }
    });
    effect(() => {
      if (this.tab() === 'insights') this.insightsOpened.set(true);
    });

    // AECI-1948: `/admin/requests` links a correction here at
    // `#admin-vendor-field-corrections`. The sections render only once the vendor
    // loads, after the router's own fragment scroll (and `InitialFragmentScroller`)
    // found nothing, so the page lands the fragment itself, once. The same gap
    // `vendor-integration-detail-page.ts` closes: not a second scroll model.
    effect(() => {
      if (!this.vendor() || this.fragmentHandled) return;
      this.fragmentHandled = true;
      const hash = this.document.defaultView?.location.hash.replace(/^#/, '') ?? '';
      if (!hash) return;
      untracked(() =>
        afterNextRender(
          () => {
            // The section the heading names, so its panel's top edge shows too.
            const el = this.document.getElementById(hash);
            (el?.closest('section') ?? el)?.scrollIntoView?.({
              block: 'start',
              behavior: 'instant',
            });
          },
          { injector: this.injector },
        ),
      );
    });

    // AECI-777 — feed the shell's breadcrumb. An effect rather than a line inside
    // `load()` so a refetch republishes too, and so the id travels with the label
    // (the store keys on it to reject a label left over from the last page).
    effect(() => {
      const v = this.vendor();
      if (v) this.breadcrumbs.publish(this.vendorId(), v.company_name);
    });
  }

  protected retry(): void {
    void this.load();
  }

  /** Drop everything that belongs to the vendor the page was showing, so nothing of
   *  it stays on screen, or in a pending confirmation, once the route names another. */
  private resetVendorState(): void {
    this.vendor.set(null);
    this.fragmentHandled = false;
    this.notFound.set(false);
    this.loadFailed.set(false);
    this.vendorRefreshFailed.set(false);
    this.liveMessage.set('');

    this.revokePendingId.set(null);
    this.revokeSeat.set(null);
    this.revokeFailedMessage.set('');
    this.revokeInternalNote.set('');
    this.seatRefocusIds = [];

    this.logoSavedPending = false;
    this.logoDialog()?.close();
    this.logoDialogMessage.set('');

    this.productRows.set([]);
    this.productTotal.set(0);
    this.productPage.set(1);
    this.productsLoading.set(true);
    this.productsFailed.set(false);
    this.productsRequested = false;

    this.billing.set(null);
    this.billingLoading.set(true);
    this.billingFailed.set(false);
    this.billingRequested = false;

    this.auditRows.set([]);
    this.auditTotal.set(0);
    this.auditPage.set(1);
    this.auditScope.set('all');
    this.auditLoading.set(true);
    this.auditFailed.set(false);
    this.auditEmailsAvailable.set(true);
  }

  private async load(): Promise<void> {
    const id = this.vendorId();
    if (!id) {
      this.notFound.set(true);
      this.loading.set(false);
      return;
    }
    this.loading.set(true);
    this.loadFailed.set(false);
    this.notFound.set(false);
    try {
      const vendor = await this.api.getVendor(id);
      // A reply for a vendor the route has moved away from is dropped (AECI-2131).
      if (this.vendorId() !== id) return;
      this.vendor.set(vendor);
    } catch (err) {
      if (this.vendorId() !== id) return;
      // A 404 is a different message from "we couldn't load it": one means the
      // id is wrong, the other means retrying might work.
      if (isStatus(err, 404)) this.notFound.set(true);
      else this.loadFailed.set(true);
    } finally {
      if (this.vendorId() === id) this.loading.set(false);
    }
  }

  /** A grant wrote N licenses and one `license.granted` row per license
   *  (AECI-1370). The Billing tab's license list and the audit trail both reload. */
  protected onLicensesGranted(): void {
    void this.loadBilling();
    void this.loadAudit();
  }

  /** A license was extended, re-referenced or revoked (AECI-1371), a bulk run changed
   *  some, or a grant was withdrawn (AECI-1615). Each writes an audit row and changes
   *  the Billing view, so both reload.
   *
   *  AECI-2001: a success can remove the control that held focus. The form closes at
   *  once, and the refetch can take the row's last action or the bulk bar with it. So
   *  focus moves to `headingId`, the section's heading, after each of those renders, but
   *  only if it fell to the page body. */
  protected async onLicenseChanged(headingId: string): Promise<void> {
    this.focusHeadingIfLost(headingId);
    void this.loadAudit();
    await this.loadBilling();
    this.focusHeadingIfLost(headingId);
  }

  /** AECI-1381: the billing email was set or cleared. Patch the shown value from the
   *  response, so the tab updates without a refetch, then reload the audit trail for
   *  the `billing_account.email_changed` row. */
  protected onBillingEmailChanged(email: string | null): void {
    this.billing.update((b) =>
      b?.billing_account
        ? { ...b, billing_account: { ...b.billing_account, billing_email: email } }
        : b,
    );
    this.liveMessage.set(
      email === null
        ? $localize`:@@admin.vendors.billing.email.cleared:Billing email removed.`
        : $localize`:@@admin.vendors.billing.email.saved:Billing email saved.`,
    );
    void this.loadAudit();
  }

  protected onLegalNameChanged(legalName: string | null): void {
    this.billing.update((b) => (b ? { ...b, legal_name: legalName } : b));
    this.liveMessage.set(
      legalName === null
        ? $localize`:@@admin.vendors.billing.legalName.cleared:Company legal name removed.`
        : $localize`:@@admin.vendors.billing.legalName.saved:Company legal name saved.`,
    );
    void this.loadAudit();
  }

  protected onAnnounce(message: string): void {
    this.liveMessage.set(message);
  }

  // ── Seats ──────────────────────────────────────────────────────────────────

  /** A seat's Remove seat. From the click, never an effect (NG0602). The dialog opens
   *  on its title (the Title-First Dialog Rule). */
  protected askRevoke(seat: AdminVendorSeatRow): void {
    this.revokeFailedMessage.set('');
    this.revokeInternalNote.set('');
    this.seatRefocusIds = [];
    this.revokeSeat.set(seat);
    this.seatDialog()?.open();
  }

  /** A seat's Remove seat button, the dialog's opener. */
  protected seatRevokeTriggerId(userId: string): string {
    return 'seat-revoke-open-' + userId;
  }

  /**
   * The seat dialog has closed and the page is visible again: announce, then put focus
   * back. On a cancel the CDK returns it to Remove seat. After a removal that button is
   * gone, so the queues' rule picks the seat that took its place, else the Seats heading.
   */
  protected onRevokeClosed(result: AdminFormDialogResult): void {
    const ids = this.seatRefocusIds;
    this.seatRefocusIds = [];
    this.revokeSeat.set(null);
    this.revokeFailedMessage.set('');
    this.revokeInternalNote.set('');
    if (result.message) this.liveMessage.set(result.message);
    this.refocus(ids);
  }

  /**
   * AECI-2001, the AECI-1989 rule: after the next render, move focus to the element `id`
   * names (a section heading with `tabindex="-1"`), but only when focus was lost to the
   * page body. Never pull the operator back from somewhere they have moved on to.
   */
  private focusHeadingIfLost(id: string): void {
    afterNextRender(
      () => {
        const active = this.document.activeElement;
        if (active && active !== this.document.body) return;
        this.document.getElementById(id)?.focus();
      },
      { injector: this.injector },
    );
  }

  /**
   * Remove one seat: the danger form's `(confirmed)`, with the trimmed reason.
   *
   * The row is dropped from the roster on success rather than refetched — the
   * server returns 204 with no body, and the seat is gone by definition. The
   * audit trail IS reloaded, because the revoke wrote a row to it. A refusal stays in
   * the dialog, where the danger form focuses it.
   */
  protected async confirmRevoke(seat: AdminVendorSeatRow, reason: string): Promise<void> {
    const id = this.vendorId();
    if (!id || this.revokePendingId()) return;
    // §5.0d parent contract: clear the error and go busy, both synchronously.
    this.revokeFailedMessage.set('');
    this.revokePendingId.set(seat.user_id);
    try {
      await this.api.revokeSeat(id, seat.user_id, reason, this.revokeInternalNote().trim());
      // The route moved to another vendor while the revoke ran: its roster is not this one.
      if (this.vendorId() !== id) return;
      const index = this.seats().findIndex((s) => s.user_id === seat.user_id);
      this.vendor.update((v) =>
        v && v.seats ? { ...v, seats: v.seats.filter((s) => s.user_id !== seat.user_id) } : v,
      );
      // The row is gone: the queues' focus rule picks the seat that took its place,
      // or the Seats heading when none is left (AECI-2112).
      const next = queueFocusAfterRemoval(index, 1, 1, this.seats());
      this.seatRefocusIds =
        next.kind === 'row'
          ? [this.seatRevokeTriggerId(next.row.user_id), 'admin-vendor-seats']
          : ['admin-vendor-seats'];
      this.revokePendingId.set(null);
      this.seatDialog()?.finish(
        $localize`:@@admin.vendors.seats.announce.revoked2:Seat removed for ${this.seatName(seat)}:NAME:. The vendor's subscriptions are unchanged.`,
      );
      void this.loadAudit();
    } catch (err) {
      if (this.vendorId() !== id) return;
      this.revokePendingId.set(null);
      this.revokeFailedMessage.set(
        isStatus(err, 404)
          ? $localize`:@@admin.vendors.seats.error.gone:That seat is already gone. Reload to see the current roster.`
          : $localize`:@@admin.vendors.seats.error.failed:Something went wrong. Please try again.`,
      );
    } finally {
      this.revokePendingId.set(null);
    }
  }

  /**
   * A seat was provisioned. Refetch the vendor rather than splicing the roster:
   * the response reports the write, not the resulting `AdminVendorSeatRow` (which
   * carries `display_name`, `work_email_verified` and the GoTrue-resolved email
   * this endpoint never looks up). The audit trail reloads too, because the
   * provision wrote a row to it.
   *
   * The `noop` case still refetches — cheap, and the roster on screen may be
   * stale in some other way if the seat already existed without being visible.
   *
   * AECI-2001: a quiet refetch, not `load()`. `load()` blanks the page to "Loading",
   * which destroyed the control and dropped focus to the page body. The control closes
   * back to "Add a seat" and focuses it; the Seats heading is the fallback. A failed
   * refetch leaves the roster without the new seat, so the Seats section says the list
   * may be out of date and offers a retry.
   */
  protected async onSeatProvisioned(): Promise<void> {
    void this.loadAudit();
    await this.refreshSeats();
    this.focusHeadingIfLost('admin-vendor-seats');
  }

  /** The stale-roster notice's retry (AECI-2001). */
  protected retrySeatsRefresh(): void {
    void this.refreshSeats();
  }

  private async refreshSeats(): Promise<void> {
    const id = this.vendorId();
    const ok = await this.refreshVendor();
    if (this.vendorId() === id) this.vendorRefreshFailed.set(!ok);
  }

  /** The return to AECi wrote `owned_at` and audit rows (AECI-1415). The committed
   *  `owned_at` is applied at once, so the section is right even if the refetch fails
   *  (AECI-2001). The return form is then gone, so focus moves to the Record ownership
   *  heading, if it was lost. The return needs no seats and changes none, so a failed
   *  refetch leaves nothing on screen out of date. */
  protected async onRecordsReturned(result: AdminReturnRecordsResponse): Promise<void> {
    const id = this.vendorId();
    if (result.vendor_id === id) {
      this.vendor.update((v) =>
        v ? { ...v, owned_at: result.owned_at, open_proposal_count: 0 } : v,
      );
    }
    this.focusHeadingIfLost('admin-vendor-ownership');
    void this.loadAudit();
    await this.refreshVendor();
    this.focusHeadingIfLost('admin-vendor-ownership');
  }

  /**
   * Refetch the vendor without blanking the page (AECI-1238, AECI-1623, AECI-2001).
   * A reply for a vendor the route has left is dropped. A failure leaves the old state
   * on screen and resolves `false`; a caller whose section can be out of date says so.
   */
  private async refreshVendor(): Promise<boolean> {
    const id = this.vendorId();
    try {
      const vendor = await this.api.getVendor(id);
      if (this.vendorId() === id) this.vendor.set(vendor);
      return true;
    } catch {
      return false;
    }
  }

  /** A suspension write committed, with its audit row (AECI-1623). */
  protected onSuspensionChanged(): void {
    void this.loadAudit();
  }

  /**
   * Terminate banned the seats, cleared `owned_at`, and ended the licenses (AECI-1623). Not
   * `load()`: that blanks the page to "Loading", which would unmount the section mid-way
   * through its own refund re-read. A failed refetch leaves the old roster on screen,
   * because the section already says what happened. Billing refetches on its next visit.
   */
  protected async onVendorTerminated(): Promise<void> {
    void this.loadAudit();
    this.billingRequested = false;
    if (this.tab() === 'billing') void this.loadBilling();
    await this.refreshVendor();
  }

  /**
   * A listing hide or restore committed, or the listing moved under the operator
   * (AECI-1238). The company read carries the hide state and the product list, the
   * Products tab shows each product's state, and the write filed an audit row, so all
   * three refetch. Not `load()`: that blanks the page and unmounts the section the
   * operator just used. A failed refetch leaves the old state on screen.
   */
  protected async onListingChanged(): Promise<void> {
    void this.loadAudit();
    this.productsRequested = false;
    if (this.tab() === 'products') void this.loadProducts(true);
    await this.refreshVendor();
  }

  /** Display name, else email (AECI-1277) — the rule shared with the claim pages. */
  protected seatName(seat: AdminVendorSeatRow): string {
    return seatLabel(seat, this.vendor()?.seat_emails_available !== false);
  }

  /** Whether the seat has a non-blank display name, so the row's second line
   *  carries the email. Without one the email IS the label, so it is not
   *  repeated. */
  protected seatHasName(seat: AdminVendorSeatRow): boolean {
    return !!seat.display_name?.trim();
  }

  /**
   * The seat's email, or why there isn't one.
   *
   * Three states, not two — this is the distinction whose absence caused a day of
   * confusion in production. `seat_emails_available === false` means the GoTrue
   * seam could not be reached at all, so a blank says nothing about the account;
   * `true` with no email means that account genuinely has none.
   */
  protected seatEmail(seat: AdminVendorSeatRow): string {
    return seatEmailText(seat.email, this.vendor()?.seat_emails_available !== false);
  }

  // ── Products ───────────────────────────────────────────────────────────────

  protected goToProductPage(page: number): void {
    this.productPage.set(page);
    void this.loadProducts();
  }

  /** AECI-2202: a logo, connector type or facts save from a row's Actions dialog. A
   *  quiet refetch keeps the table on screen, so focus goes back to that row's Actions. */
  protected onProductEdited(): void {
    void this.loadAudit();
    void this.loadProducts(true);
  }

  protected retryProducts(): void {
    void this.loadProducts();
  }

  /** `quiet` keeps the table on screen during the refetch, so a row action that
   *  triggered it keeps its focus (AECI-1238). A failed quiet refetch still fails loud. */
  private async loadProducts(quiet = false): Promise<void> {
    const id = this.vendorId();
    if (!id) return;
    this.productsRequested = true;
    if (!quiet) this.productsLoading.set(true);
    this.productsFailed.set(false);
    try {
      const response = await this.api.listProducts(id, {
        page: this.productPage(),
        perPage: this.productPerPage,
      });
      if (this.vendorId() !== id) return;
      this.productRows.set(response.data);
      this.productTotal.set(response.total);
    } catch {
      if (this.vendorId() !== id) return;
      this.productsFailed.set(true);
      this.productRows.set([]);
      this.productTotal.set(0);
    } finally {
      if (this.vendorId() === id) this.productsLoading.set(false);
    }
  }

  // ── Billing ────────────────────────────────────────────────────────────────

  protected retryBilling(): void {
    void this.loadBilling();
  }

  private async loadBilling(): Promise<void> {
    const id = this.vendorId();
    if (!id) return;
    this.billingRequested = true;
    // A refetch after a grant keeps the tab on screen: blanking it to "Loading"
    // would detach the grant control the operator just used and drop its focus.
    if (!this.billing()) this.billingLoading.set(true);
    this.billingFailed.set(false);
    try {
      const billing = await this.api.getBilling(id);
      if (this.vendorId() === id) this.billing.set(billing);
    } catch {
      if (this.vendorId() === id) this.billingFailed.set(true);
    } finally {
      if (this.vendorId() === id) this.billingLoading.set(false);
    }
  }

  // ── Audit ──────────────────────────────────────────────────────────────────

  protected setScope(scope: AdminVendorAuditScope): void {
    if (this.auditScope() === scope) return;
    this.auditScope.set(scope);
    // Scope change resets to page 1: staying on page 4 of a narrower result set
    // lands on an empty page that reads as "nothing happened".
    this.auditPage.set(1);
    void this.loadAudit();
  }

  protected goToAuditPage(page: number): void {
    this.auditPage.set(page);
    void this.loadAudit();
  }

  protected retryAudit(): void {
    void this.loadAudit();
  }

  private async loadAudit(): Promise<void> {
    const id = this.vendorId();
    if (!id) return;
    this.auditLoading.set(true);
    this.auditFailed.set(false);
    try {
      const response = await this.api.listAudit(id, {
        page: this.auditPage(),
        perPage: this.auditPerPage,
        scope: this.auditScope(),
      });
      if (this.vendorId() !== id) return;
      this.auditRows.set(response.data);
      this.auditTotal.set(response.total);
      this.auditEmailsAvailable.set(response.actor_emails_available);
    } catch {
      if (this.vendorId() !== id) return;
      this.auditFailed.set(true);
      this.auditRows.set([]);
      this.auditTotal.set(0);
    } finally {
      if (this.vendorId() === id) this.auditLoading.set(false);
    }
  }
}

/** Structural, not `instanceof`: the admin bundle is lazily split, so an
 *  `HttpErrorResponse` crossing a chunk boundary can fail an identity check. */
function isStatus(err: unknown, status: number): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === status;
}
