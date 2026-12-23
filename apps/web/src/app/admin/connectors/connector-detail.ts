import { DatePipe } from '@angular/common';
import {
  Component,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { ActivatedRoute, RouterLink } from '@angular/router';

import {
  PAIR_SURFACE_COUNT_KEYS,
  type AdminAuditRow,
  type AdminConnectorCatalogDetail,
  type AdminConnectorMapping,
  type AdminConnectorCounts,
  type AdminConnectorEvidencedPairRow,
  type AdminConnectorReachablePairRow,
  type AdminConnectorStubRow,
  type AdminNote,
  type ConnectorCatalogManagementResponse,
  type ConnectorStubMappingEditResponse,
} from '@aeci/shared';

import { AecSelect, type AecSelectOption } from '../../shared/aec-select/aec-select';
import { AecButton } from '../../shared/button/button';
import { Chip } from '../../shared/chip/chip';
import { FIELD_INPUT_CLASS } from '../../shared/form-field/form-field-classes';
import { AecIcon } from '../../shared/icon/icon';
import {
  AdminDialogBody,
  AdminFormDialog,
  injectRefocus,
  type AdminFormDialogResult,
} from '../console/admin-form-dialog';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { adminStatusTone } from '../console/status-tones';
import { AdminBreadcrumbStore } from '../admin-breadcrumb.store';
import { ADMIN_DETAIL_FALLBACK_LABELS } from '../admin-nav';
import { AdminNotes } from '../admin-notes';
import { AdminPaginator } from '../admin-paginator';
import { AuditTrail } from '../audit/audit-trail';
import { AdminConnectorsApi } from './admin-connectors-api';
import { mappingStatusLabel, mappingStatusTone } from './connector-labels';
import { ManagedByControl } from './managed-by-control';
import { MappingEditControl } from './mapping-edit-control';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { CONSOLE_FACT_VALUE_CLASS, CONSOLE_FOREST_LINK_CLASS } from '../console/console-detail';

const STUB_PAGE_SIZE = 25;
const PAIR_PAGE_SIZE = 25;
const AUDIT_PAGE_SIZE = 25;

type StubState =
  | 'any'
  | 'undecided'
  | 'mapped'
  | 'ruled_out'
  | 'out_of_scope'
  | 'no_record'
  | 'ambiguous_parked';

/**
 * `/admin/connectors/:id` — one catalogue, in five sections (AECI-722 /
 * `docs/ADMIN_PANEL_SPEC.md` §5.9).
 *
 * Stacked sections rather than tabs, following `/admin/vendors/:id`: they are
 * read together, so a route per tab would buy nothing but resolvers.
 *
 *  1. **Catalogue** — the connector, the lane, the flip control, the handover.
 *  2. **Surfaces** — where the crawl reads from, and when each last delivered.
 *     Above the fold on purpose: this is the freshness signal `STAGE_2_SPEC.md`
 *     §8.9(4) makes this screen answerable for, and burying it would defeat the
 *     one duty the screen inherited.
 *  3. **Triage** — the listings, filtered. The undecided ones are the backlog.
 *  4. **Pairs** — evidenced and reachable, as two independent tables (§13.3:
 *     one `<table>` per lane, never group-header rows in one `<tbody>`).
 *  5. **Audit** — the shared `<aec-audit-trail>`, which carries both the
 *     handovers and the sync's own run rows.
 *
 * Four independent fetches from one `afterNextRender`, each with its own
 * loading/failed pair, so a slow or broken section costs that section and not the
 * page.
 */
@Component({
  selector: 'aec-connector-detail',
  imports: [
    AdminDialogBody,
    AdminFormDialog,
    AecButton,
    AecFormSubmit,
    AecIcon,
    Chip,
    DatePipe,
    AecSelect,
    AdminNotes,
    AdminPaginator,
    AuditTrail,
    ManagedByControl,
    MappingEditControl,
    NewTabIcon,
    RouterLink,
  ],
  templateUrl: './connector-detail.html',
})
export class ConnectorDetail {
  private readonly api = inject(AdminConnectorsApi);
  private readonly route = inject(ActivatedRoute);
  private readonly breadcrumbs = inject(AdminBreadcrumbStore);
  private readonly refocus = injectRefocus();
  private readonly mappingDialog = viewChild.required(AdminFormDialog);

  // AECI-2125: the console recipe.
  protected readonly t = CONSOLE_TABLE;
  /**
   * "Machine proposals only" and "Include removed": two independent on/off
   * toggles, so each is its own 44px framed button, not an option in the
   * one-of-several segmented frame. Pressed: the Forest fill and the tick, as the
   * segmented filter draws it, so the state is never colour alone.
   */
  protected readonly toggleClass =
    'inline-flex min-h-11 items-center gap-2 rounded-control border border-(--border-strong) bg-(--surface-base) px-4 text-t-14 font-semibold leading-none text-(--text-primary) hover:bg-(--surface-sunken) aria-pressed:border-(--accent-primary) aria-pressed:bg-(--accent-primary) aria-pressed:text-(--surface-base) focus-visible:outline-3 focus-visible:outline-offset-3 forced-colors:aria-pressed:bg-[Highlight] forced-colors:aria-pressed:text-[HighlightText]';
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly tone = adminStatusTone;
  protected readonly statusTone = mappingStatusTone;
  /** Facts as label over value, in as many columns as fit (mock-up 14 `.facts-dl`). */
  protected readonly factsClass =
    'grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-x-6 gap-y-4';
  protected readonly factValueClass = CONSOLE_FACT_VALUE_CLASS;
  /** A link in a panel or a cell's body: Forest, underlined at rest. */
  protected readonly inlineLinkClass = CONSOLE_FOREST_LINK_CLASS;
  /** A neutral box for a fact or a section's own failure: sunken, hairline. */
  protected readonly neutralBoxClass =
    'rounded-control border border-(--border-default) bg-(--surface-sunken) p-4';

  protected readonly catalogId = signal(this.route.snapshot.paramMap.get('id') ?? '');

  /** What the heading says until the fetch resolves — the SAME word the shell's
   *  breadcrumb shows for this section, from the one place it is defined. */
  protected readonly fallbackHeading = ADMIN_DETAIL_FALLBACK_LABELS['connectors'] ?? '';

  // ── Catalogue ──────────────────────────────────────────────────────────────
  protected readonly catalog = signal<AdminConnectorCatalogDetail | null>(null);
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly notFound = signal(false);
  protected readonly liveMessage = signal('');

  // ── Triage ─────────────────────────────────────────────────────────────────
  protected readonly stubs = signal<readonly AdminConnectorStubRow[]>([]);
  protected readonly stubTotal = signal(0);
  protected readonly stubPage = signal(1);
  protected readonly stubPerPage = STUB_PAGE_SIZE;
  protected readonly stubLoading = signal(true);
  protected readonly stubFailed = signal(false);
  protected readonly stubNotes = signal<readonly AdminNote[]>([]);
  protected readonly stubState = signal<StubState>('any');
  protected readonly proposalsOnly = signal(false);
  protected readonly includeRemoved = signal(false);
  protected readonly stubSearch = signal('');
  protected readonly stubSearchDraft = signal('');

  protected readonly stateOptions: readonly AecSelectOption[] = [
    { value: 'any', label: $localize`:@@admin.connectors.stub.state.any:Any state` },
    {
      value: 'undecided',
      label: $localize`:@@admin.connectors.stub.state.undecided:Not yet reviewed`,
    },
    { value: 'mapped', label: $localize`:@@admin.connectors.stub.state.mapped:Matched` },
    { value: 'ruled_out', label: $localize`:@@admin.connectors.stub.state.ruledOut:Ruled out` },
    {
      value: 'out_of_scope',
      label: $localize`:@@admin.connectors.stub.state.outOfScope:Out of scope`,
    },
    { value: 'no_record', label: $localize`:@@admin.connectors.stub.state.noRecord:No record` },
    {
      value: 'ambiguous_parked',
      label: $localize`:@@admin.connectors.stub.state.parked:Parked as ambiguous`,
    },
  ];

  // ── Pairs ──────────────────────────────────────────────────────────────────
  protected readonly reachablePairs = signal<readonly AdminConnectorReachablePairRow[]>([]);
  protected readonly reachableTotal = signal(0);
  protected readonly reachablePage = signal(1);
  protected readonly reachableLoading = signal(true);
  protected readonly reachableFailed = signal(false);
  protected readonly reachableNotes = signal<readonly AdminNote[]>([]);

  protected readonly evidencedPairs = signal<readonly AdminConnectorEvidencedPairRow[]>([]);
  protected readonly evidencedTotal = signal(0);
  protected readonly evidencedPage = signal(1);
  protected readonly evidencedLoading = signal(true);
  protected readonly evidencedFailed = signal(false);
  protected readonly evidencedNotes = signal<readonly AdminNote[]>([]);
  protected readonly pairPerPage = PAIR_PAGE_SIZE;

  // ── Audit ──────────────────────────────────────────────────────────────────
  protected readonly auditRows = signal<readonly AdminAuditRow[]>([]);
  protected readonly auditTotal = signal(0);
  protected readonly auditPage = signal(1);
  protected readonly auditPerPage = AUDIT_PAGE_SIZE;
  protected readonly auditLoading = signal(true);
  protected readonly auditFailed = signal(false);
  protected readonly auditEmailsAvailable = signal(true);

  protected readonly stubsEmpty = computed(() => !this.stubLoading() && this.stubs().length === 0);

  constructor() {
    afterNextRender(() => {
      void this.load();
      void this.loadStubs();
      void this.loadReachable();
      void this.loadEvidenced();
      void this.loadAudit();
    });

    // AECI-777 — feed the shell's breadcrumb. An effect rather than a line inside
    // `load()` so a refetch republishes too, and so the id travels with the label
    // (the store keys on it to reject a label left over from the last page).
    effect(() => {
      const c = this.catalog();
      if (c) this.breadcrumbs.publish(this.catalogId(), c.connector_product.name);
    });
  }

  // ── Catalogue ──────────────────────────────────────────────────────────────

  private async load(): Promise<void> {
    const id = this.catalogId();
    if (!id) {
      this.notFound.set(true);
      this.loading.set(false);
      return;
    }
    this.loading.set(true);
    this.loadFailed.set(false);
    this.notFound.set(false);
    try {
      this.catalog.set(await this.api.getCatalog(id));
    } catch (err) {
      // A 404 is a different message from "we couldn't load it": one means the id
      // is wrong, the other means retrying might work.
      if (isStatus(err, 404)) this.notFound.set(true);
      else this.loadFailed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  protected retry(): void {
    void this.load();
  }

  /**
   * The flip returns the committed readout, so the section updates with no
   * refetch — the same reason `/admin/vendors/:id` patches its entitlement in
   * place. The handover block and the audit trail DO need a refetch: the handover
   * is derived server-side from the audit row this action just wrote, and it is
   * suppressed entirely on the way back to `review`.
   */
  protected onManagementChanged(result: ConnectorCatalogManagementResponse): void {
    this.catalog.update((c) => (c ? { ...c, managed_by: result.managed_by } : c));
    void this.load();
    void this.loadAudit();
  }

  protected onAnnounce(message: string): void {
    this.liveMessage.set(message);
  }

  /**
   * AECI-724: only a vendor-managed catalogue takes mapping edits. On a
   * review-managed one the endpoint 409s, because the next sync page would
   * overwrite the edit, so the control is not rendered at all.
   */
  protected readonly mappingsEditable = computed(() => this.catalog()?.managed_by === 'vendor');

  /** AECI-2549: the mapping the Edit dialog shows, and its listing's label. A
   *  snapshot taken in the opener's click, kept until `(closed)`, so a refilter or
   *  the saved row replacing it cannot swap the form under the operator. */
  protected readonly mappingEdit = signal<{
    mapping: AdminConnectorMapping;
    listing: string;
  } | null>(null);
  /** The open mapping's PATCH is in flight: the dialog cannot be dismissed. */
  protected readonly mappingBusy = signal(false);

  /** A mapping row's Edit: open the dialog. Runs in the click, never an effect. */
  protected openMappingEdit(mapping: AdminConnectorMapping, listing: string): void {
    this.mappingBusy.set(false);
    this.mappingEdit.set({ mapping, listing });
    this.mappingDialog().open();
  }

  /** The dialog has closed, so the page is visible again (AECI-2126): the region
   *  says what the save did. Focus returns to Edit through the CDK. The saved row
   *  keeps its id, so Edit survives the swap; `refocus` covers a re-rendered one. */
  protected onMappingDialogClosed(result: AdminFormDialogResult): void {
    const open = this.mappingEdit();
    this.mappingEdit.set(null);
    this.mappingBusy.set(false);
    if (result.message) this.liveMessage.set(result.message);
    if (open) this.refocus([`map-${open.mapping.id}-edit`]);
  }

  /**
   * The PATCH returns the committed row, so it replaces the one in the table with
   * no refetch. The audit trail does refetch: the edit wrote a row filed under this
   * catalogue. The counts block is left alone until the next load, the same as the
   * managed-by flip leaves it.
   */
  protected onMappingChanged(result: ConnectorStubMappingEditResponse): void {
    if (!result.changed) return;
    this.stubs.update((rows) =>
      rows.map((row) =>
        row.id !== result.stub_id
          ? row
          : {
              ...row,
              mappings: row.mappings.map((m) => (m.id === result.mapping.id ? result.mapping : m)),
            },
      ),
    );
    void this.loadAudit();
  }

  // ── Triage ─────────────────────────────────────────────────────────────────

  protected onStubSearchInput(event: Event): void {
    this.stubSearchDraft.set((event.target as HTMLInputElement).value);
  }

  protected submitStubSearch(): void {
    this.stubSearch.set(this.stubSearchDraft().trim());
    this.refilterStubs();
  }

  protected onStubStateChange(value: string | null): void {
    this.stubState.set((value as StubState | null) ?? 'any');
    this.refilterStubs();
  }

  protected toggleProposalsOnly(): void {
    this.proposalsOnly.update((v) => !v);
    this.refilterStubs();
  }

  protected toggleIncludeRemoved(): void {
    this.includeRemoved.update((v) => !v);
    this.refilterStubs();
  }

  protected goToStubPage(page: number): void {
    this.stubPage.set(page);
    void this.loadStubs();
  }

  protected retryStubs(): void {
    void this.loadStubs();
  }

  private refilterStubs(): void {
    this.stubPage.set(1);
    void this.loadStubs();
  }

  private async loadStubs(): Promise<void> {
    const id = this.catalogId();
    if (!id) return;
    this.stubLoading.set(true);
    this.stubFailed.set(false);
    try {
      const state = this.stubState();
      const search = this.stubSearch();
      const response = await this.api.listStubs(id, {
        page: this.stubPage(),
        perPage: this.stubPerPage,
        ...(state === 'any' ? {} : { state }),
        ...(this.proposalsOnly() ? { proposals_only: 'true' } : {}),
        ...(this.includeRemoved() ? { include_removed: 'true' } : {}),
        ...(search ? { search } : {}),
      });
      this.stubs.set(response.data);
      this.stubTotal.set(response.total);
      this.stubNotes.set(response.advisories);
    } catch {
      this.stubFailed.set(true);
      this.stubs.set([]);
      this.stubTotal.set(0);
      this.stubNotes.set([]);
    } finally {
      this.stubLoading.set(false);
    }
  }

  // ── Pairs ──────────────────────────────────────────────────────────────────

  protected goToReachablePage(page: number): void {
    this.reachablePage.set(page);
    void this.loadReachable();
  }

  protected goToEvidencedPage(page: number): void {
    this.evidencedPage.set(page);
    void this.loadEvidenced();
  }

  protected retryReachable(): void {
    void this.loadReachable();
  }

  protected retryEvidenced(): void {
    void this.loadEvidenced();
  }

  private async loadReachable(): Promise<void> {
    const id = this.catalogId();
    if (!id) return;
    this.reachableLoading.set(true);
    this.reachableFailed.set(false);
    try {
      const response = await this.api.listPairs(id, {
        lane: 'reachable',
        page: this.reachablePage(),
        perPage: this.pairPerPage,
      });
      // The response is a discriminated union; narrow rather than cast, so a
      // server that answered with the wrong lane cannot render as this one.
      if (response.lane === 'reachable') {
        this.reachablePairs.set(response.data);
        this.reachableTotal.set(response.total);
        this.reachableNotes.set(response.advisories);
      }
    } catch {
      this.reachableFailed.set(true);
      this.reachablePairs.set([]);
      this.reachableTotal.set(0);
      this.reachableNotes.set([]);
    } finally {
      this.reachableLoading.set(false);
    }
  }

  private async loadEvidenced(): Promise<void> {
    const id = this.catalogId();
    if (!id) return;
    this.evidencedLoading.set(true);
    this.evidencedFailed.set(false);
    try {
      const response = await this.api.listPairs(id, {
        lane: 'evidenced',
        page: this.evidencedPage(),
        perPage: this.pairPerPage,
      });
      if (response.lane === 'evidenced') {
        this.evidencedPairs.set(response.data);
        this.evidencedTotal.set(response.total);
        this.evidencedNotes.set(response.advisories);
      }
    } catch {
      this.evidencedFailed.set(true);
      this.evidencedPairs.set([]);
      this.evidencedTotal.set(0);
      this.evidencedNotes.set([]);
    } finally {
      this.evidencedLoading.set(false);
    }
  }

  // ── Audit ──────────────────────────────────────────────────────────────────

  protected goToAuditPage(page: number): void {
    this.auditPage.set(page);
    void this.loadAudit();
  }

  protected retryAudit(): void {
    void this.loadAudit();
  }

  private async loadAudit(): Promise<void> {
    const id = this.catalogId();
    if (!id) return;
    this.auditLoading.set(true);
    this.auditFailed.set(false);
    try {
      const response = await this.api.listAudit(id, {
        page: this.auditPage(),
        perPage: this.auditPerPage,
      });
      this.auditRows.set(response.data);
      this.auditTotal.set(response.total);
      this.auditEmailsAvailable.set(response.actor_emails_available);
    } catch {
      this.auditFailed.set(true);
      this.auditRows.set([]);
      this.auditTotal.set(0);
    } finally {
      this.auditLoading.set(false);
    }
  }

  // ── Labels ─────────────────────────────────────────────────────────────────

  /**
   * Whether the GoTrue seam answered when resolving the handover's actor.
   *
   * `false` means the operator's name is missing because the seam was
   * unreachable, NOT because the row has no actor — the same three-state
   * discipline the vendor audit trail carries, applied to a single row.
   */
  protected actorEmailsAvailableForHandover(): boolean {
    return this.catalog()?.actor_emails_available ?? true;
  }

  protected authorshipLabel(value: string | null): string {
    switch (value) {
      case 'platform':
        return $localize`:@@admin.connectors.authorship.platform:Written by the platform`;
      case 'partner':
        return $localize`:@@admin.connectors.authorship.partner:Written by app vendors`;
      case 'mixed':
        return $localize`:@@admin.connectors.authorship.mixed:Mixed authorship`;
      default:
        return $localize`:@@admin.connectors.authorship.unknown:Not recorded`;
    }
  }

  protected statusLabel(status: string): string {
    return mappingStatusLabel(status);
  }

  /**
   * `connector_pairs.surface`, in words.
   *
   * `unknown` is now an EXPLICIT case and the default returns the raw value, the
   * same shape as `statusLabel` above. It used to fall through to "Unclassified",
   * which is how AECI-906's `derived` would have rendered — and those two are
   * opposite claims. `unknown` means a page exists and nobody has read it.
   * `derived` means no page exists at all, and the pair was enumerated from a
   * closed, published connector list. A `derived` row reading "Unclassified"
   * would tell an operator there is triage to do where there is none.
   */
  protected surfaceLabel(surface: string): string {
    switch (surface) {
      case 'curated':
        return $localize`:@@admin.connectors.surface.curated:Curated`;
      case 'generated':
        return $localize`:@@admin.connectors.surface.generated:Auto-generated`;
      case 'derived':
        return $localize`:@@admin.connectors.surface.derived:Derived (no page)`;
      case 'unknown':
        return $localize`:@@admin.connectors.surface.unknown:Unclassified`;
      default:
        return surface;
    }
  }

  /**
   * The reachable lane's rows split by surface, for the readout above its table.
   *
   * Mapped over `PAIR_SURFACE_COUNT_KEYS` (`@aeci/shared`) rather than written
   * out, so the next surface added to the vocabulary appears here on its own. A
   * hand-written list is precisely what dropped `derived` on the server side, and
   * a derived-only catalogue — Kroo Connector, Trimble AppXchange — is the case
   * where this readout is the only thing on the screen saying the rows exist.
   */
  protected pairSurfaceCounts(
    counts: AdminConnectorCounts,
  ): readonly { surface: string; label: string; count: number }[] {
    return Object.entries(PAIR_SURFACE_COUNT_KEYS).map(([surface, key]) => ({
      surface,
      label: this.surfaceLabel(surface),
      count: counts[key],
    }));
  }
}

/** Structural, not `instanceof`: the admin bundle is lazily split, so an
 *  `HttpErrorResponse` crossing a chunk boundary can fail an identity check. */
function isStatus(err: unknown, status: number): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === status;
}
