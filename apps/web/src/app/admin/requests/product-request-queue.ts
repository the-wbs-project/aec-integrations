import { DOCUMENT, DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import type {
  AdminProductRequest,
  DecideProductRequest,
  ListProductRequestsResponse,
  ProductRequestStatus,
} from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { Chip } from '../../shared/chip/chip';
import { FIELD_HINT_CLASS } from '../../shared/form-field/form-field-classes';
import { LogoOrInitial } from '../../shared/logo-or-initial/logo-or-initial';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import {
  ProductCombobox,
  type ProductComboboxItem,
  type ProductComboboxSearch,
} from '../../shared/product-combobox/product-combobox';
import { AdminSummaryStore } from '../admin-summary.store';
import { AdminRequestsApi } from './admin-requests-api';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';
import { AdminDisclosureButton } from '../console/disclosure-button';
import { adminStatusTone, type AdminStatusKey } from '../console/status-tones';
import {
  QUEUE_BODY_CLASS,
  QUEUE_DETAIL_GRID_CLASS,
  QUEUE_FACTS_CLASS,
} from '../reviews/queue-classes';
import { CONSOLE_FOREST_LINK_CLASS } from '../console/console-detail';
import {
  RequestDecision,
  type RequestDecisionChoice,
  type RequestDecisionOption,
} from './request-decision';
import { RequestDecisionPanel } from './request-decision-panel';
import { RequestStatusTabs, type RequestTab, type SectionTab } from './request-status-tabs';

/** One request covers the backlog. The API caps `perPage` at 100. */
const PAGE_SIZE = 100;

/** The three decisions on an open row. */
type Decision = 'added' | 'already_listed' | 'declined';

/** What the API's refusal means for the open panel. */
type Refusal = 'not_promoted' | 'gone' | 'failed';

/** Each tab's API statuses (AECI-1950): Added and Already listed are both Accepted. */
const TAB_STATUSES: Record<SectionTab, readonly ProductRequestStatus[]> = {
  open: ['open'],
  accepted: ['added', 'already_listed'],
  declined: ['declined'],
};

/**
 * Product requests from vendors (AECI-1377, `docs/ADMIN_PANEL_SPEC.md` §5.16 and
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.6): the second section of `/admin/requests`.
 * A seated vendor asked us to add the OTHER product of an integration, because the
 * catalog does not list it.
 *
 * Each open row has three decisions, through the page's one decision pattern
 * (`RequestDecision`, AECI-1950, §5.17a), each in the section's one dialog (AECI-2483).
 * **Added** and **Already listed** each take a catalog product, chosen with the shared
 * `aec-product-combobox` over the public `GET /api/products`, which lists promoted
 * products only. The picker is projected into the panel, and its result counts speak
 * in the dialog's own region. The order for Added is create, promote, then decide, so the picker
 * cannot offer a product that is not there yet, and the route's
 * `422 PRODUCT_NOT_PROMOTED` says so if it is raced. **Decline** takes a required
 * reason, which the vendor is shown.
 *
 * The Accepted tab reads two API statuses, `added` and `already_listed`, and merges
 * them newest first in the web layer, so the API keeps its one-status filter. A
 * decided row stays in the list with its outcome chip and line, once the dialog has
 * closed. A request another admin decided first (`422 INVALID_STATE_TRANSITION`, or a
 * `404`) closes the dialog and reloads the section with an announcement, as the
 * early-unassign section does.
 */
@Component({
  selector: 'aec-product-request-queue',
  imports: [
    AdminDialogBody,
    AdminDisclosureButton,
    AdminFormDialog,
    AecButton,
    Chip,
    DatePipe,
    LogoOrInitial,
    NewTabIcon,
    ProductCombobox,
    RequestDecision,
    RequestDecisionPanel,
    RequestStatusTabs,
    RouterLink,
  ],
  host: { class: 'mt-14 block' },
  template: `
    <section aria-labelledby="admin-product-requests-heading" data-testid="product-request-queue">
      <h2
        id="admin-product-requests-heading"
        tabindex="-1"
        class="text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3"
        i18n="@@admin.productRequests.heading"
      >
        Product requests from vendors
      </h2>
      <p [class]="captionClass" class="mt-2 max-w-prose" i18n="@@admin.productRequests.lede">
        Products a vendor asked us to add so it can list an integration with them. To add one,
        create it in the review app and promote it, then mark it Added here.
      </p>

      <!-- AECI-1950: the page's one tab set. Accepted is Added plus Already listed. -->
      <aec-request-status-tabs
        labelId="admin-product-requests-status-label"
        [value]="tab()"
        (changed)="setTab($event)"
      />

      <p class="sr-only" role="status" aria-live="polite">{{ liveMessage() }}</p>

      @if (loading()) {
        <p class="mt-6 text-t-16 text-(--text-secondary)" i18n="@@admin.productRequests.loading">
          Loading product requests…
        </p>
      } @else if (loadFailed()) {
        <div role="alert" [class]="panelClass" class="mt-6">
          <p class="text-t-16 font-semibold text-(--text-primary)">
            <span i18n="@@admin.productRequests.loadFailed"
              >We couldn't load product requests.</span
            >
          </p>
          <button
            aecButton
            variant="secondary"
            class="mt-4"
            (click)="load()"
            i18n="@@admin.requests.retry"
          >
            Try again
          </button>
        </div>
      } @else if (rows().length === 0) {
        <p [class]="t.empty" class="mt-6" i18n="@@admin.productRequests.empty">
          No product requests match this filter.
        </p>
      } @else {
        @if (truncated()) {
          <p
            [class]="captionClass"
            class="mt-6"
            data-testid="product-requests-capped"
            i18n="@@admin.productRequests.cappedNote"
          >
            Showing the first {{ rows().length }} of {{ total() }} product requests. Decide these to
            see the rest.
          </p>
        }
        <div
          [class]="t.region"
          class="mt-6"
          role="region"
          tabindex="0"
          aria-labelledby="admin-product-requests-caption"
        >
          <table [class]="t.table" class="min-w-[52rem]">
            <caption
              id="admin-product-requests-caption"
              [class]="t.caption"
              i18n="@@admin.productRequests.heading"
            >
              Product requests from vendors
            </caption>
            <thead>
              <tr>
                <th scope="col" [class]="t.head">
                  <span class="sr-only" i18n="@@admin.reviews.col.details">Details</span>
                </th>
                <th scope="col" [class]="t.head" i18n="@@admin.requests.col.product">Product</th>
                <th scope="col" [class]="t.head" i18n="@@admin.productRequests.vendor">Vendor</th>
                <th scope="col" [class]="t.head" i18n="@@admin.productRequests.theirProduct">
                  Their product
                </th>
                <th scope="col" [class]="t.head">
                  <span i18n="@@admin.requests.meta.submitted">Submitted</span>
                </th>
                <th scope="col" [class]="t.head">
                  <span i18n="@@admin.requests.filter.status.label">Status</span>
                </th>
              </tr>
            </thead>
            @for (r of rows(); track r.id) {
              <tbody [attr.data-product-request]="r.id">
                <tr [class]="isOpen(r.id) ? t.rowOpen : t.row">
                  <td [class]="t.disclosure">
                    <aec-admin-disclosure-button
                      [expanded]="isOpen(r.id)"
                      [controls]="'product-request-' + r.id + '-detail'"
                      [label]="rowLabel(r)"
                      (toggled)="toggleRow(r.id)"
                    />
                  </td>
                  <th scope="row" [id]="'product-request-' + r.id" [class]="t.rowHead">
                    {{ r.name }}
                    <span [class]="t.sub">{{ r.maker }}</span>
                  </th>
                  <td [class]="t.cell">
                    @if (r.vendor; as vendor) {
                      <a [routerLink]="['/admin/vendors', vendor.id]" [class]="t.link">{{
                        vendor.name
                      }}</a>
                    } @else {
                      <span class="text-(--text-secondary)" i18n="@@admin.productRequests.gone"
                        >No longer on record</span
                      >
                    }
                  </td>
                  <td [class]="t.cell">
                    @if (r.context_product; as product) {
                      {{ product.name }}
                    } @else {
                      <span class="text-(--text-secondary)" i18n="@@admin.productRequests.gone"
                        >No longer on record</span
                      >
                    }
                  </td>
                  <td [class]="t.nowrap">{{ r.created_at | date: 'medium' }}</td>
                  <td [class]="t.cell">
                    <aec-chip density="dense" [tone]="statusTone(r.status)">{{
                      statusLabel(r.status)
                    }}</aec-chip>
                  </td>
                </tr>
                <tr
                  [id]="'product-request-' + r.id + '-detail'"
                  [class]="t.detailRow"
                  [hidden]="!isOpen(r.id)"
                >
                  <td [attr.colspan]="columnCount" [class]="t.detailCell">
                    <div [class]="t.detailInner">
                      <div [class]="detailGridClass">
                        <div class="grid min-w-0 content-start gap-4">
                          <dl [class]="factsClass">
                            <div>
                              <dt [class]="labelClass" i18n="@@admin.productRequests.maker">
                                Maker
                              </dt>
                              <dd class="mt-1">{{ r.maker }}</dd>
                            </div>
                            @if (r.website) {
                              <div class="min-w-0">
                                <dt [class]="labelClass" i18n="@@admin.listingRequests.website">
                                  Website
                                </dt>
                                <dd class="mt-1 break-all">
                                  {{ r.website }}
                                  <a
                                    [href]="r.website"
                                    target="_blank"
                                    rel="noopener nofollow"
                                    [class]="inlineLinkClass"
                                    class="ms-1"
                                    ><span i18n="@@admin.listingRequests.open">Open</span>
                                    <aec-new-tab-icon
                                  /></a>
                                </dd>
                              </div>
                            }
                          </dl>
                          @if (r.body) {
                            <div>
                              <p [class]="labelClass" i18n="@@admin.productRequests.note">Note</p>
                              <p [class]="bodyClass" class="mt-2">{{ r.body }}</p>
                            </div>
                          }
                        </div>

                        <div class="grid min-w-0 content-start gap-4">
                          @if (r.status !== 'open') {
                            <!-- AECI-1950: a decided row stays, and focus lands here after its decision. -->
                            <p
                              [id]="'product-request-' + r.id + '-outcome'"
                              tabindex="-1"
                              class="text-t-14 text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3"
                              data-testid="product-request-outcome"
                            >
                              {{ outcomeLine(r) }}
                            </p>
                          } @else {
                            <!-- AECI-2483: each opener opens the section's dialog below. -->
                            <aec-request-decision
                              [idBase]="'product-request-' + r.id"
                              [describedBy]="'product-request-' + r.id"
                              [options]="decisionOptions().get(r.id) ?? []"
                              (opened)="openDecision(r.id, $event)"
                            />
                          }
                        </div>
                      </div>
                    </div>
                  </td>
                </tr>
              </tbody>
            }
          </table>
        </div>
      }

      <!-- AECI-2483: the section's one decision dialog, outside the rows, so the decided
           row's re-render or a reload cannot destroy it mid-write. -->
      <aec-admin-form-dialog
        #dlg
        [dialogTitle]="dialogOption()?.formLabel ?? ''"
        [description]="dialogOption()?.summary ?? null"
        [busy]="pendingId() !== null"
        [wide]="true"
        testId="request-decision-dialog"
        (closed)="onDialogClosed($event)"
      >
        <ng-template aecAdminDialogBody>
          @if (dialogRow(); as r) {
            @if (dialogOption(); as option) {
              <aec-request-decision-panel
                [idBase]="'product-request-' + r.id"
                [option]="option"
                [reasonHint]="reasonHint"
                [reasonMaxLength]="reasonMaxLength"
                [busy]="pendingId() === r.id"
                [error]="formError()"
                (cancelled)="dlg.close()"
                (confirmed)="decide(r, $event)"
              >
                <!-- The product picker, projected into Added and Already listed. -->
                @if (option.kind === 'accept') {
                  <div class="grid gap-2">
                    @if (chosen(); as product) {
                      <p [class]="labelClass">
                        <span i18n="@@admin.productRequests.product.label"
                          >The product in the catalog</span
                        >
                      </p>
                      <div
                        class="flex max-w-sm items-center gap-3 rounded-control border border-(--border-default) bg-(--surface-base) px-3 py-2"
                        data-testid="product-request-chosen"
                      >
                        <aec-logo-or-initial
                          [claimStatus]="'stored'"
                          [src]="product.logo_url ?? null"
                          [name]="product.name"
                          size="sm"
                        />
                        <span class="flex min-w-0 flex-1 flex-col">
                          <span class="truncate text-t-14 font-semibold text-(--text-primary)">{{
                            product.name
                          }}</span>
                          @if (product.vendor; as vendor) {
                            <span class="truncate text-t-13 text-(--text-secondary)">{{
                              vendor.name
                            }}</span>
                          }
                        </span>
                        <button
                          aecButton
                          variant="secondary"
                          compact
                          (click)="changeProduct(r.id)"
                          [attr.aria-label]="changeLabel(product.name)"
                          i18n="@@admin.productRequests.product.change"
                        >
                          Change
                        </button>
                      </div>
                    } @else {
                      <label
                        [for]="'product-request-search-' + r.id"
                        [class]="labelClass"
                        i18n="@@admin.productRequests.product.label"
                        >The product in the catalog</label
                      >
                      <aec-product-combobox
                        class="max-w-sm"
                        [inputId]="'product-request-search-' + r.id"
                        [search]="search"
                        [invalid]="!!formError()"
                        [describedBy]="
                          'product-request-search-hint-' +
                          r.id +
                          (formError() ? ' product-request-' + r.id + '-error' : '')
                        "
                        (picked)="onPicked($event)"
                        (announce)="dlg.say($event)"
                      />
                      <p
                        [id]="'product-request-search-hint-' + r.id"
                        [class]="hintClass"
                        i18n="@@admin.productRequests.product.hint"
                      >
                        Only promoted products are listed. Promote a new product first.
                      </p>
                    }
                  </div>
                }
              </aec-request-decision-panel>
            }
          }
        </ng-template>
      </aec-admin-form-dialog>
    </section>
  `,
})
export class ProductRequestQueue {
  private readonly api = inject(AdminRequestsApi);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();
  private readonly dialog = viewChild.required(AdminFormDialog);

  // AECI-2111: the console recipe and the queues' shared detail-row classes.
  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inlineLinkClass = CONSOLE_FOREST_LINK_CLASS;
  protected readonly detailGridClass = QUEUE_DETAIL_GRID_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  protected readonly factsClass = QUEUE_FACTS_CLASS;
  /** Disclosure, product, vendor, their product, submitted, status. */
  protected readonly columnCount = 6;
  /** The API's maximum for a decline reason. */
  protected readonly reasonMaxLength = 1000;
  protected readonly reasonHint = $localize`:@@admin.productRequests.reason.hint:The vendor sees this reason.`;

  /** The rows whose detail is open. */
  private readonly openIds = signal<ReadonlySet<string>>(new Set());

  protected readonly rows = signal<readonly AdminProductRequest[]>([]);
  protected readonly total = signal(0);
  protected readonly truncated = computed(() => this.total() > this.rows().length);
  private loadSeq = 0;
  protected readonly tab = signal<SectionTab>('open');
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly liveMessage = signal('');

  /** The row and decision the dialog shows. Kept until `(closed)`, so the dialog's
   *  content does not vanish while it closes. */
  protected readonly dialogId = signal<string | null>(null);
  protected readonly dialogKey = signal<Decision | null>(null);
  protected readonly chosen = signal<ProductComboboxItem | null>(null);
  /** The row whose decision is running. */
  protected readonly pendingId = signal<string | null>(null);
  /** The dialog's refusal, for the panel and the picker. */
  protected readonly formError = signal<string | null>(null);
  /** The decided row, applied once the dialog has closed. */
  private decidedOnClose: AdminProductRequest | null = null;

  /** The public product search, A to Z: promoted products only. */
  protected readonly search: ProductComboboxSearch = (query) => this.api.searchProducts(query);

  /** Each row's decisions, built once per list so the panel's input stays stable. */
  protected readonly decisionOptions = computed(
    () => new Map(this.rows().map((r) => [r.id, this.buildOptions(r)])),
  );
  protected readonly dialogRow = computed(
    () => this.rows().find((r) => r.id === this.dialogId()) ?? null,
  );
  protected readonly dialogOption = computed(
    () =>
      this.decisionOptions()
        .get(this.dialogId() ?? '')
        ?.find((o) => o.key === this.dialogKey()) ?? null,
  );

  constructor() {
    afterNextRender(() => void this.load());
  }

  protected async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.loadFailed.set(false);
    try {
      const pages = await Promise.all(
        TAB_STATUSES[this.tab()].map((status) =>
          this.api.listProductRequests({ status, page: 1, perPage: PAGE_SIZE }),
        ),
      );
      if (seq !== this.loadSeq) return;
      const merged = mergeNewestFirst(pages);
      this.rows.set(merged.rows);
      this.total.set(merged.total);
    } catch {
      if (seq === this.loadSeq) this.loadFailed.set(true);
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  protected setTab(tab: RequestTab): void {
    // This section shows no In review tab (AECI-1948), so the tab group never emits it.
    if (tab === 'in_review') return;
    if (this.tab() === tab) return;
    this.tab.set(tab);
    this.formError.set(null);
    void this.load();
  }

  /** A row's decision: open the dialog. Runs in the opener's click, never an effect. */
  protected openDecision(id: string, key: string): void {
    this.dialogId.set(id);
    this.dialogKey.set(key as Decision);
    this.chosen.set(null);
    this.formError.set(null);
    this.decidedOnClose = null;
    this.dialog().open();
  }

  /**
   * The dialog has closed, so the page is visible again (AECI-2126). A decided row
   * changes now, the region announces, and focus goes to the row's outcome line. After
   * a lost race the list reloads first. Cancel leaves focus on the opener.
   */
  protected async onDialogClosed(result: AdminFormDialogResult): Promise<void> {
    const id = this.dialogId();
    const key = this.dialogKey();
    const decided = this.decidedOnClose;
    this.decidedOnClose = null;
    this.dialogId.set(null);
    this.dialogKey.set(null);
    this.chosen.set(null);
    this.formError.set(null);
    if (decided) {
      this.rows.update((list) => list.map((r) => (r.id === decided.id ? decided : r)));
    }
    if (result.message) this.liveMessage.set(result.message);
    if (result.reload) await this.load();
    if (!id) return;
    this.refocus([
      `product-request-${id}-outcome`,
      `product-request-${id}-${key}`,
      'admin-product-requests-heading',
    ]);
  }

  /** Change: the picker comes back, and focus goes to it, because the button is gone
   *  and focus must not fall out of the dialog. */
  protected changeProduct(id: string): void {
    this.chosen.set(null);
    this.focusAfterRender(`product-request-search-${id}`);
  }

  protected onPicked(product: ProductComboboxItem): void {
    this.chosen.set(product);
    this.formError.set(null);
  }

  protected async decide(row: AdminProductRequest, choice: RequestDecisionChoice): Promise<void> {
    if (this.pendingId()) return;
    const kind = choice.key as Decision;

    let body: DecideProductRequest;
    if (kind === 'declined') {
      body = { outcome: kind, reason: choice.reason };
    } else {
      const product = this.chosen();
      if (!product) {
        // Refused before any request: the picker is the field to fix.
        this.formError.set(
          $localize`:@@admin.productRequests.error.product:Choose the product in the catalog.`,
        );
        this.focusAfterRender(`product-request-search-${row.id}`);
        return;
      }
      body = { outcome: kind, product_id: product.id };
    }

    this.formError.set(null);
    this.pendingId.set(row.id);
    try {
      const decided = await this.api.decideProductRequest(row.id, body);
      this.summaryStore.decrement('requests');
      this.decidedOnClose = decided;
      this.pendingId.set(null);
      this.dialog().finish(this.doneMessage(kind, row.name));
    } catch (err) {
      this.pendingId.set(null);
      switch (refusalOf(err)) {
        case 'not_promoted':
          this.fail(
            row.id,
            $localize`:@@admin.productRequests.error.notPromoted:That product is not promoted yet. Promote it from the review app, then try again.`,
          );
          break;
        case 'gone':
          // Another admin decided it first. The badge is theirs to have decremented.
          this.dialog().finish(
            $localize`:@@admin.productRequests.announce.alreadyDecidedReloaded:Already decided. The list has been reloaded.`,
            { reload: true },
          );
          break;
        default:
          this.fail(
            row.id,
            $localize`:@@admin.requests.action.failed:Something went wrong. Please try again.`,
          );
      }
    }
  }

  protected outcomeLine(row: AdminProductRequest): string {
    const product = row.resolved_product?.name ?? row.name;
    switch (row.status) {
      case 'added':
        return $localize`:@@admin.productRequests.outcome.added:Added as ${product}:PRODUCT:.`;
      case 'already_listed':
        return $localize`:@@admin.productRequests.outcome.alreadyListed:Already listed as ${product}:PRODUCT:.`;
      case 'declined': {
        const reason = row.decline_reason ?? '';
        return $localize`:@@admin.productRequests.outcome.declined:Declined. Reason: ${reason}:REASON:`;
      }
      default:
        return '';
    }
  }

  protected changeLabel(name: string): string {
    return $localize`:@@admin.productRequests.product.changeAria:Change the product, now ${name}:PRODUCT:`;
  }

  private doneMessage(kind: Decision, name: string): string {
    switch (kind) {
      case 'added':
        return $localize`:@@admin.productRequests.announce.added:${name}:NAME: marked as added. The vendor has been told.`;
      case 'already_listed':
        return $localize`:@@admin.productRequests.announce.alreadyListed:${name}:NAME: marked as already listed. The vendor has been told.`;
      case 'declined':
        return $localize`:@@admin.productRequests.announce.declined:${name}:NAME: declined. The vendor has been told.`;
    }
  }

  /** The chip tone for a product request status. Exhaustive: a new status fails to compile. */
  protected statusTone(status: ProductRequestStatus) {
    let key: AdminStatusKey;
    switch (status) {
      case 'open':
        key = 'open';
        break;
      case 'added':
        key = 'added';
        break;
      case 'already_listed':
        key = 'alreadyListed';
        break;
      case 'declined':
        key = 'declined';
        break;
    }
    return adminStatusTone(key);
  }

  /** The exact outcome in words, for the row's chip. */
  protected statusLabel(status: ProductRequestStatus): string {
    switch (status) {
      case 'open':
        return $localize`:@@admin.requests.filter.status.open:Open`;
      case 'added':
        return $localize`:@@admin.productRequests.filter.added:Added`;
      case 'already_listed':
        return $localize`:@@admin.productRequests.filter.alreadyListed:Already listed`;
      case 'declined':
        return $localize`:@@admin.productRequests.filter.declined:Declined`;
    }
  }

  protected isOpen(id: string): boolean {
    return this.openIds().has(id);
  }

  protected toggleRow(id: string): void {
    this.openIds.update((ids) => {
      const next = new Set(ids);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** The row's name, true open or closed: `aria-expanded` carries the state. */
  protected rowLabel(row: AdminProductRequest): string {
    const name = row.name;
    const vendor = row.vendor?.name ?? $localize`:@@admin.productRequests.gone:No longer on record`;
    return $localize`:@@admin.productRequests.row.label:Product request for ${name}:name: from ${vendor}:vendor:`;
  }

  private buildOptions(row: AdminProductRequest): readonly RequestDecisionOption[] {
    const name = row.name;
    return [
      {
        key: 'added',
        kind: 'accept',
        label: $localize`:@@admin.productRequests.action.added:Added`,
        formLabel: $localize`:@@admin.productRequests.form.added:Mark ${name}:NAME: as added`,
        summary: $localize`:@@admin.productRequests.added.summary:Choose the product you added. The request is marked Added and the vendor is told it can now list its integration.`,
        confirmLabel: $localize`:@@admin.productRequests.confirm.added:Mark as added`,
        busyLabel: $localize`:@@admin.productRequests.saving:Saving…`,
      },
      {
        key: 'already_listed',
        kind: 'accept',
        label: $localize`:@@admin.productRequests.action.alreadyListed:Already listed`,
        formLabel: $localize`:@@admin.productRequests.form.alreadyListed:Mark ${name}:NAME: as already listed`,
        summary: $localize`:@@admin.productRequests.alreadyListed.summary:Choose the product the catalog already lists. The request is marked Already listed and the vendor is told which product it is.`,
        confirmLabel: $localize`:@@admin.productRequests.confirm.alreadyListed:Mark as already listed`,
        busyLabel: $localize`:@@admin.productRequests.saving:Saving…`,
      },
      {
        key: 'declined',
        kind: 'decline',
        label: $localize`:@@admin.productRequests.action.decline:Decline`,
        formLabel: $localize`:@@admin.productRequests.form.declined:Decline ${name}:NAME:`,
        summary: $localize`:@@admin.productRequests.declined.summary:The request is declined and the vendor is told the reason.`,
        confirmLabel: $localize`:@@admin.productRequests.confirm.declined:Decline request`,
        busyLabel: $localize`:@@admin.productRequests.declining:Declining…`,
      },
    ];
  }

  /** Show a refusal in the open dialog and move focus to it: the disabled confirm
   *  dropped it (AECI-1994). */
  private fail(id: string, message: string): void {
    this.formError.set(message);
    this.focusAfterRender(`product-request-${id}-error`);
  }

  /** Focus an element once the next render lands. The dialog renders in the CDK
   *  overlay on `document.body`, outside this component. */
  private focusAfterRender(elementId: string): void {
    afterNextRender(
      { write: () => this.document.getElementById(elementId)?.focus() },
      { injector: this.injector },
    );
  }
}

/**
 * One list from the tab's pages, in the API's own order: `created_at DESC, id ASC`.
 * Timestamps and ids compare as code points, which is the API's `BINARY` order. A
 * row is kept once. Past one page the note reports the summed total.
 */
function mergeNewestFirst(pages: readonly ListProductRequestsResponse[]): {
  rows: AdminProductRequest[];
  total: number;
} {
  if (pages.length === 1) return { rows: [...pages[0]!.data], total: pages[0]!.total };
  const seen = new Set<string>();
  const rows: AdminProductRequest[] = [];
  for (const page of pages) {
    for (const row of page.data) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }
  rows.sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const total = pages.reduce((sum, page) => sum + page.total, 0);
  return { rows: rows.slice(0, PAGE_SIZE), total };
}

/** Map a failed decision to what the panel does next. */
function refusalOf(err: unknown): Refusal {
  if (!(err instanceof HttpErrorResponse)) return 'failed';
  const code = (err.error as { error?: { code?: unknown } } | null)?.error?.code;
  if (err.status === 422 && code === 'PRODUCT_NOT_PROMOTED') return 'not_promoted';
  if (err.status === 422 || err.status === 404) return 'gone';
  return 'failed';
}
