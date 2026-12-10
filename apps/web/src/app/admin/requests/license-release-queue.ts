import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  LOCALE_ID,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import type {
  AdminLicenseReleaseRequest,
  DecideLicenseReleaseRequest,
  LicenseReleaseRequestStatus,
} from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { Chip } from '../../shared/chip/chip';
import { AdminSummaryStore } from '../admin-summary.store';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { AdminDisclosureButton } from '../console/disclosure-button';
import { adminStatusTone, type AdminStatusKey } from '../console/status-tones';
import { QUEUE_BODY_CLASS, QUEUE_DETAIL_GRID_CLASS } from '../reviews/queue-classes';
import { formatTermDate } from '../../shared/term-date/format-term-date';
import { AdminRequestsApi } from './admin-requests-api';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';
import {
  RequestDecision,
  type RequestDecisionChoice,
  type RequestDecisionOption,
} from './request-decision';
import { RequestStatusTabs, type RequestTab, type SectionTab } from './request-status-tabs';

/** One request covers the backlog. The API caps `perPage` at 100. */
const PAGE_SIZE = 100;

/** The two decisions on an open row. */
type Decision = 'approve' | 'decline';

/** What the API's refusal means for the open panel. */
type Refusal = 'decided' | 'license_moved' | 'failed';

/** Each tab's API status (AECI-1950: Approved is Accepted). */
const TAB_STATUS: Record<SectionTab, LicenseReleaseRequestStatus> = {
  open: 'open',
  accepted: 'approved',
  declined: 'declined',
};

/**
 * Early-unassign requests (AECI-1373, `docs/ADMIN_PANEL_SPEC.md` §5.17 and
 * `VENDOR_SIGNUP_PROCESS.md` decision 11): the third section of `/admin/requests`. An
 * owner seat asked AECi to take a license off its product before renewal.
 *
 * Each open row has two decisions, through the page's one decision panel
 * (`RequestDecision`, AECI-1950, §5.17a). **Approve** confirms what it does: the
 * license comes off the product now and goes back to the vendor's pool, still live,
 * with its term dates unchanged, and the product is on Free until a license is
 * assigned to it. **Decline** takes a required reason, which the vendor is shown. A
 * decided row stays in the list with its outcome chip and outcome line, and focus
 * moves to that line, because the panel it was in is gone.
 *
 * `409 RELEASE_REQUEST_NOT_OPEN` (another admin decided it first) announces "Already
 * decided" and reloads the list without touching the badge: the winner already
 * decremented it. `409 LICENSE_NOT_ASSIGNED` keeps the approve panel open and says the
 * license is no longer on that product, so the operator declines instead. The section
 * keeps its own polite region, like the section above it.
 */
@Component({
  selector: 'aec-license-release-queue',
  imports: [
    AdminDisclosureButton,
    AecButton,
    Chip,
    DatePipe,
    RequestDecision,
    RequestStatusTabs,
    RouterLink,
  ],
  host: { class: 'mt-14 block' },
  templateUrl: './license-release-queue.html',
})
export class LicenseReleaseQueue {
  private readonly api = inject(AdminRequestsApi);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly locale = inject(LOCALE_ID);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  // AECI-2111: the console recipe and the queues' shared detail-row classes.
  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly detailGridClass = QUEUE_DETAIL_GRID_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  /** Disclosure, product, vendor, subscription, submitted, status. */
  protected readonly columnCount = 6;
  /** The API's maximum for a decline reason. */
  protected readonly reasonMaxLength = 1000;
  protected readonly reasonHint = $localize`:@@admin.licenseReleases.reason.hint:The vendor sees this reason. The subscription stays on the product until renewal.`;

  /** The rows whose detail is open. */
  private readonly openIds = signal<ReadonlySet<string>>(new Set());

  protected readonly rows = signal<readonly AdminLicenseReleaseRequest[]>([]);
  protected readonly total = signal(0);
  protected readonly truncated = computed(() => this.total() > this.rows().length);
  /** Bumped per `load()`, so a response for an earlier tab never lands last. */
  private loadSeq = 0;
  protected readonly tab = signal<SectionTab>('open');
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly liveMessage = signal('');

  /** The row whose panel is open. One at a time. */
  protected readonly openId = signal<string | null>(null);
  /** The row whose decision is running. */
  protected readonly pendingId = signal<string | null>(null);
  /** The row whose last decision was refused, and the refusal. */
  protected readonly errorId = signal<string | null>(null);
  protected readonly formError = signal<string | null>(null);

  /** Each row's decisions, built once per list so the panel's input stays stable. */
  protected readonly decisionOptions = computed(
    () => new Map(this.rows().map((r) => [r.id, this.buildOptions(r)])),
  );

  constructor() {
    afterNextRender(() => void this.load());
  }

  protected async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.loadFailed.set(false);
    try {
      const res = await this.api.listLicenseReleaseRequests({
        status: TAB_STATUS[this.tab()],
        page: 1,
        perPage: PAGE_SIZE,
      });
      if (seq !== this.loadSeq) return;
      this.rows.set(res.data);
      this.total.set(res.total);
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
    this.onClosed();
    void this.load();
  }

  /** A panel opened: it closes any other, and an earlier refusal no longer applies. */
  protected onOpened(id: string): void {
    this.openId.set(id);
    this.clearError();
  }

  protected onClosed(): void {
    this.openId.set(null);
    this.clearError();
  }

  private clearError(): void {
    this.errorId.set(null);
    this.formError.set(null);
  }

  protected async decide(
    row: AdminLicenseReleaseRequest,
    choice: RequestDecisionChoice,
  ): Promise<void> {
    if (this.pendingId()) return;
    const kind = choice.key as Decision;
    const body: DecideLicenseReleaseRequest =
      kind === 'decline' ? { action: 'decline', reason: choice.reason } : { action: 'approve' };

    this.clearError();
    this.pendingId.set(row.id);
    try {
      const decided = await this.api.decideLicenseReleaseRequest(row.id, body);
      this.openId.set(null);
      this.settle(decided);
      this.summaryStore.decrement('requests');
      this.liveMessage.set(this.doneMessage(kind, this.productName(row)));
    } catch (err) {
      switch (refusalOf(err)) {
        case 'decided':
          // Another admin got there first. The badge is theirs to have decremented.
          this.openId.set(null);
          this.liveMessage.set(
            $localize`:@@admin.licenseReleases.announce.alreadyDecided:Already decided. The list has been reloaded.`,
          );
          void this.load();
          break;
        case 'license_moved':
          this.fail(
            row.id,
            $localize`:@@admin.licenseReleases.error.licenseMoved:The subscription is no longer on this product. Decline the request instead.`,
          );
          break;
        default:
          this.fail(
            row.id,
            $localize`:@@admin.requests.action.failed:Something went wrong. Please try again.`,
          );
      }
    } finally {
      this.pendingId.set(null);
    }
  }

  /** The row's refusal, for its panel. */
  protected errorFor(id: string): string | null {
    return this.errorId() === id ? this.formError() : null;
  }

  /** The product the request is about, for headings and announcements. */
  protected productName(row: AdminLicenseReleaseRequest): string {
    return (
      row.product?.name ??
      $localize`:@@admin.licenseReleases.productGone:A product no longer on record`
    );
  }

  /** The license is no longer live on the product the owner asked about. */
  protected licenseMoved(row: AdminLicenseReleaseRequest): boolean {
    const license = row.license;
    return (
      row.status === 'open' &&
      (!license || license.ended_at !== null || license.assigned_product_id !== row.product_id)
    );
  }

  /**
   * "Term ends Jun 30, 2027", in UTC like every term date on the console. With no end,
   * only a Stripe license renews monthly. Any other source reads "No end date".
   */
  protected termLine(row: AdminLicenseReleaseRequest): string | null {
    const license = row.license;
    if (!license) return null;
    if (license.ends_at === null) {
      return license.source === 'stripe'
        ? $localize`:@@admin.licenseReleases.term.monthly:Monthly, renews until cancelled`
        : $localize`:@@admin.licenseReleases.term.noEnd:No end date`;
    }
    const date = formatTermDate(license.ends_at, this.locale);
    return $localize`:@@admin.licenseReleases.term.ends:Term ends ${date}:DATE:`;
  }

  protected outcomeLine(row: AdminLicenseReleaseRequest): string {
    switch (row.status) {
      case 'approved':
        return $localize`:@@admin.licenseReleases.outcome.approved:Approved. The subscription went back to the vendor's pool.`;
      case 'declined': {
        const reason = row.decision_note ?? '';
        return $localize`:@@admin.licenseReleases.outcome.declined:Declined. Reason: ${reason}:REASON:`;
      }
      default:
        return '';
    }
  }

  protected approveSummary(row: AdminLicenseReleaseRequest): string {
    const name = this.productName(row);
    return $localize`:@@admin.licenseReleases.approve.summary:The subscription comes off ${name}:NAME: now and goes back to the vendor's pool. It stays live and its term dates do not change. ${name}:NAME: is on the Free plan until a subscription is put on it.`;
  }

  private doneMessage(kind: Decision, name: string): string {
    return kind === 'approve'
      ? $localize`:@@admin.licenseReleases.announce.approved:Subscription freed from ${name}:NAME:. The vendor has been told.`
      : $localize`:@@admin.licenseReleases.announce.declined:Request for ${name}:NAME: declined. The vendor has been told.`;
  }

  /** The chip tone for a request status. Exhaustive: a new status fails to compile. */
  protected statusTone(status: LicenseReleaseRequestStatus) {
    let key: AdminStatusKey;
    switch (status) {
      case 'open':
        key = 'open';
        break;
      case 'approved':
        key = 'approved';
        break;
      case 'declined':
        key = 'declined';
        break;
    }
    return adminStatusTone(key);
  }

  /** The exact outcome in words, for the row's chip. */
  protected statusLabel(status: LicenseReleaseRequestStatus): string {
    switch (status) {
      case 'open':
        return $localize`:@@admin.requests.filter.status.open:Open`;
      case 'approved':
        return $localize`:@@admin.licenseReleases.filter.approved:Approved`;
      case 'declined':
        return $localize`:@@admin.licenseReleases.filter.declined:Declined`;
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
  protected rowLabel(row: AdminLicenseReleaseRequest): string {
    const product = this.productName(row);
    const vendor = row.vendor?.name ?? $localize`:@@admin.productRequests.gone:No longer on record`;
    return $localize`:@@admin.licenseReleases.row.label:Early-unassign request for ${product}:product: from ${vendor}:vendor:`;
  }

  private buildOptions(row: AdminLicenseReleaseRequest): readonly RequestDecisionOption[] {
    const name = this.productName(row);
    return [
      {
        key: 'approve',
        kind: 'accept',
        label: $localize`:@@admin.licenseReleases.action.approve:Approve`,
        formLabel: $localize`:@@admin.licenseReleases.form.approve:Approve the early unassign of ${name}:NAME:`,
        summary: this.approveSummary(row),
        confirmLabel: $localize`:@@admin.licenseReleases.confirm.approve:Approve and free the subscription`,
        busyLabel: $localize`:@@admin.licenseReleases.approving:Approving…`,
        disabled: this.licenseMoved(row),
      },
      {
        key: 'decline',
        kind: 'decline',
        label: $localize`:@@admin.licenseReleases.action.decline:Decline`,
        formLabel: $localize`:@@admin.licenseReleases.form.decline:Decline the early unassign of ${name}:NAME:`,
        summary: $localize`:@@admin.licenseReleases.decline.summary:The request is declined and the vendor is told the reason.`,
        confirmLabel: $localize`:@@admin.licenseReleases.confirm.decline:Decline request`,
        busyLabel: $localize`:@@admin.licenseReleases.declining:Declining…`,
      },
    ];
  }

  /** Show a refusal in the row's open panel and move focus to it. */
  private fail(id: string, message: string): void {
    this.errorId.set(id);
    this.formError.set(message);
    this.focusAfterRender(`license-release-${id}-error`);
  }

  /** The decided row stays in the list (AECI-1950). Its chip and outcome line change in
   *  place, and focus moves to the outcome line, because the panel it was in is gone. */
  private settle(decided: AdminLicenseReleaseRequest): void {
    this.rows.update((list) => list.map((r) => (r.id === decided.id ? decided : r)));
    this.focusAfterRender(`license-release-${decided.id}-outcome`);
  }

  /** Focus an element of this section once the next render lands. */
  private focusAfterRender(elementId: string): void {
    afterNextRender(
      {
        write: () =>
          this.host.nativeElement.querySelector<HTMLElement>(`[id="${elementId}"]`)?.focus(),
      },
      { injector: this.injector },
    );
  }
}

/** Map a failed decision to what the panel does next. */
function refusalOf(err: unknown): Refusal {
  if (!(err instanceof HttpErrorResponse)) return 'failed';
  const code = (err.error as { error?: { code?: unknown } } | null)?.error?.code;
  if (err.status === 409 && code === 'RELEASE_REQUEST_NOT_OPEN') return 'decided';
  if (err.status === 409 && code === 'LICENSE_NOT_ASSIGNED') return 'license_moved';
  if (err.status === 404) return 'decided';
  return 'failed';
}
