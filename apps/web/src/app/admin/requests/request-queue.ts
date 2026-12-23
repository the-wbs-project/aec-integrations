import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { DOCUMENT } from '@angular/common';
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

import { AecButton } from '../../shared/button/button';
import { Chip } from '../../shared/chip/chip';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';

import type { AdminVendorRequest, ListVendorRequestsQuery } from '@aeci/shared';

import { AdminSummaryStore } from '../admin-summary.store';
import { AdminRequestsApi } from './admin-requests-api';
import { LicenseReleaseQueue } from './license-release-queue';
import { MoveRequestQueue } from './move-request-queue';
import { ProductRequestQueue } from './product-request-queue';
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
import { RequestStatusTabs, type RequestTab } from './request-status-tabs';

/** One request covers a launch-scale moderation backlog. The API caps `perPage`
 *  at 100; we load the max and surface a note if the server reports more. */
const QUEUE_PAGE_SIZE = 100;

/** Each tab's API status (AECI-1950): Resolved is Accepted, Rejected is Declined.
 *  In review (AECI-1948) is the status the Linear webhook sets when the issue starts. */
const TAB_STATUS: Record<RequestTab, ListVendorRequestsQuery['status']> = {
  open: 'open',
  in_review: 'in_review',
  accepted: 'resolved',
  declined: 'rejected',
};

/** The heading id of Field corrections on `/admin/vendors/:id`, where a fix is made. */
export const FIELD_CORRECTIONS_FRAGMENT = 'admin-vendor-field-corrections';

/** The two decisions on an open correction. */
type Decision = 'resolve' | 'reject';

/**
 * AECI-217 / Phase 6.10 — the admin vendor-request moderation queue, rendered in
 * the `AdminShell` layout's outlet at `/admin/requests`. The corrections sibling
 * of `/admin/reviews` (AECI-205) and of `/admin/claims` (AECI-521).
 *
 * Like the reviews queue, the gate + nav SSR via `adminSummaryResolver` (the parent
 * route), so this queue paints its shell during SSR and fetches the list
 * client-side in `afterNextRender` — the same-origin `GET /api/admin/requests`
 * carries the session cookie, which the API Worker's `requireAdmin()` verifies. It
 * never reads cookies or session state directly.
 *
 * The status tab maps to the API's `status` query param, re-fetched server-side
 * (newest-first, with `is_duplicate` / `target` hydration computed by the API):
 * Accepted is `resolved` and Declined is `rejected` (AECI-1950).
 *
 * ── ONE DECISION PATTERN (AECI-1950) ─────────────────────────────────────────
 * Chris's ruling of 2026-12-03 (option A, `ADMIN_PANEL_SPEC.md` §5.17a): the three
 * sections decide alike, through `RequestDecision`. Resolve and Reject each open the
 * section's confirm dialog (AECI-2483, one `aec-admin-form-dialog` outside the rows);
 * nothing acts on one click. Reject needs a reason. The API still accepts a reject
 * without one (`ModerateRequestSchema`), so the panel is what enforces it. The dialog
 * closes on success, and only then does the row change and the region announce. A
 * decided row stays in the list with its chip and outcome line. A
 * committed decision on an `open` row decrements `AdminSummaryStore`, so the nav badge
 * ticks down without a round-trip.
 *
 * ── THE ADMIN RECORD, THE NOTE, THE EMAIL, IN REVIEW (AECI-1948) ─────────────
 * Chris's ruling of 2026-12-03 (`ADMIN_PANEL_SPEC.md` §5.17b). Each card links to
 * `/admin/vendors/:id` at Field corrections, where the fix is made: the vendor itself,
 * or the vendor that holds the product (`record_vendor`). When no vendor owns the
 * record, AECi holds it and the row says the fix is made in the review app. Resolve
 * takes an optional note. The API emails the sender the outcome with the note on a
 * resolve or the reason on a reject (`correction-decided`). The In review tab shows
 * the rows the Linear webhook moved there.
 *
 * ── THIS QUEUE IS CORRECTIONS ONLY (AECI-922) ────────────────────────────────
 * It carried a `kind` filter — All kinds / Claims / Corrections — defaulting to
 * All, which made it a superset of `/admin/claims`. That was survivable while
 * neither screen had a counter. It stopped being survivable when both got one:
 * the nav shows a count per Operations screen and their SUM on the category
 * trigger, and a Requests count that included claims would put every open claim
 * into that sum twice.
 *
 * So the request always pins `kind: 'correction'` and the filter is gone. Claims
 * are not hidden — `/admin/claims` is the richer surface for them, with duplicate
 * detection, the product-role breakdown, the operator note and the grant/reject
 * actions this screen's generic resolve/reject cannot express. Nothing here could
 * do to a claim what that screen does.
 *
 * ── LISTING REQUESTS: REMOVED (AECI-1705) ────────────────────────────────────
 * AECI-1293 added a listing requests section here. AECI-1705 removed it: listing
 * requests reach the operator by email only (`listing-request-alert`), and the badge
 * no longer counts them.
 *
 * ── PRODUCT REQUESTS (AECI-1377) ─────────────────────────────────────────────
 * The second section, `ProductRequestQueue`: vendors asking us to add the other
 * product of an integration (`ADMIN_PANEL_SPEC.md` §5.16). The badge counts its open
 * rows too, and a decision decrements it.
 *
 * ── EARLY-UNASSIGN REQUESTS (AECI-1373) ──────────────────────────────────────
 * The third section, `LicenseReleaseQueue`: vendor owners asking us to free a license
 * before renewal (`ADMIN_PANEL_SPEC.md` §5.17). Counted in the badge and decremented on
 * a committed approve or decline, never on a lost race.
 *
 * ── MOVE REQUESTS (AECI-2452) ────────────────────────────────────────────────
 * The fourth section, `MoveRequestQueue`: vendors asking AECi to move an integration
 * they cannot move themselves (`ADMIN_PANEL_SPEC.md` §5.17c). Counted in the badge, the
 * same way.
 */
@Component({
  selector: 'aec-request-queue',
  imports: [
    AdminDialogBody,
    AdminDisclosureButton,
    AdminFormDialog,
    AecButton,
    Chip,
    DatePipe,
    LicenseReleaseQueue,
    MoveRequestQueue,
    NewTabIcon,
    ProductRequestQueue,
    RequestDecision,
    RequestDecisionPanel,
    RequestStatusTabs,
    RouterLink,
  ],
  templateUrl: './request-queue.html',
})
export class RequestQueue {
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
  protected readonly inlineLinkClass = CONSOLE_FOREST_LINK_CLASS;
  protected readonly detailGridClass = QUEUE_DETAIL_GRID_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  protected readonly factsClass = QUEUE_FACTS_CLASS;
  /** Disclosure, listing, submitter, submitted, status. */
  protected readonly columnCount = 5;
  protected readonly tone = adminStatusTone;
  /** `ModerateRequestSchema`'s maximum for the reason. */
  protected readonly reasonMaxLength = 500;
  /** AECI-1948: the note and the reason are both emailed to the sender. */
  protected readonly reasonHint = $localize`:@@admin.requests.reject.hintSent:Emailed to the sender with the outcome, and recorded in the audit log.`;
  protected readonly fieldCorrectionsFragment = FIELD_CORRECTIONS_FRAGMENT;

  /** The rows whose detail is open. */
  private readonly openIds = signal<ReadonlySet<string>>(new Set());

  /** The loaded requests (server order: newest-first). */
  private readonly requests = signal<readonly AdminVendorRequest[]>([]);
  /** Total matching the current tab reported by the server (may exceed loaded). */
  protected readonly total = signal(0);
  /** Bumped per `load()`, so a response for an earlier tab never lands last. */
  private loadSeq = 0;

  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);

  /** The request and decision the dialog shows. Kept until `(closed)`, so the dialog's
   *  content does not vanish while it closes. */
  protected readonly dialogId = signal<string | null>(null);
  protected readonly dialogKey = signal<string | null>(null);
  protected readonly dialogRow = computed(
    () => this.requests().find((r) => r.id === this.dialogId()) ?? null,
  );
  protected readonly dialogOption = computed(
    () =>
      this.decisionOptions()
        .get(this.dialogId() ?? '')
        ?.find((o) => o.key === this.dialogKey()) ?? null,
  );
  /** Id of the request whose decision is in flight. */
  protected readonly pendingId = signal<string | null>(null);
  /** The dialog's refusal. */
  protected readonly formError = signal<string | null>(null);
  /** The decided row, applied once the dialog has closed. */
  private decidedOnClose: AdminVendorRequest | null = null;
  /** Polite live-region message: the outcome of each decision. */
  protected readonly liveMessage = signal('');

  protected readonly tab = signal<RequestTab>('open');

  protected readonly visibleRequests = computed(() => this.requests());
  protected readonly loadedCount = computed(() => this.requests().length);
  /** True when the server reports more rows than we loaded (note shown). */
  protected readonly truncated = computed(() => this.total() > this.requests().length);

  /** Each row's decisions, built once per list so the panel's input stays stable. */
  protected readonly decisionOptions = computed(
    () => new Map(this.requests().map((r) => [r.id, this.buildOptions(r)])),
  );

  constructor() {
    afterNextRender(() => {
      void this.load();
    });
  }

  private async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loadFailed.set(false);
    this.loading.set(true);
    const query: Partial<ListVendorRequestsQuery> = {
      kind: 'correction',
      status: TAB_STATUS[this.tab()],
      page: 1,
      perPage: QUEUE_PAGE_SIZE,
    };
    try {
      const res = await this.api.listRequests(query);
      if (seq !== this.loadSeq) return;
      this.requests.set(res.data);
      this.total.set(res.total);
    } catch {
      if (seq === this.loadSeq) this.loadFailed.set(true);
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  protected retry(): void {
    void this.load();
  }

  protected setTab(tab: RequestTab): void {
    if (this.tab() === tab) return;
    this.tab.set(tab);
    this.formError.set(null);
    void this.load();
  }

  /** A row's decision: open the dialog. Runs in the opener's click, never an effect. */
  protected openDecision(id: string, key: string): void {
    this.dialogId.set(id);
    this.dialogKey.set(key);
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
    this.formError.set(null);
    if (decided) {
      this.requests.update((list) => list.map((r) => (r.id === decided.id ? decided : r)));
    }
    if (result.message) this.liveMessage.set(result.message);
    if (result.reload) await this.load();
    if (!id) return;
    this.refocus([`request-${id}-outcome`, `request-${id}-${key}`, 'admin-requests-heading']);
  }

  /** Only open / in-review rows can be moderated; terminal rows are read-only. */
  protected isActionable(status: AdminVendorRequest['status']): boolean {
    return status === 'open' || status === 'in_review';
  }

  /** Relative age (e.g. "3 d", "5 h", "12 min"). Browser-only — the list is empty
   *  during SSR, so `Date.now()` is never read server-side. */
  protected age(createdAt: string): string {
    const minutes = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 60_000));
    if (minutes < 60) return $localize`:@@admin.requests.age.minutes:${minutes}:COUNT: min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return $localize`:@@admin.requests.age.hours:${hours}:COUNT: h`;
    const days = Math.floor(hours / 24);
    return $localize`:@@admin.requests.age.days:${days}:COUNT: d`;
  }

  /** The exact outcome in words, for the row's chip. */
  protected statusLabel(status: AdminVendorRequest['status']): string {
    switch (status) {
      case 'open':
        return $localize`:@@admin.requests.status.open:Open`;
      case 'in_review':
        return $localize`:@@admin.requests.status.inReview:In review`;
      case 'resolved':
        return $localize`:@@admin.requests.status.resolved:Resolved`;
      case 'rejected':
        return $localize`:@@admin.requests.status.rejected:Rejected`;
    }
  }

  /** The chip tone for a request status. Exhaustive, so a new status is a compile error. */
  protected statusTone(status: AdminVendorRequest['status']) {
    let key: AdminStatusKey;
    switch (status) {
      case 'open':
        key = 'open';
        break;
      case 'in_review':
        key = 'inReview';
        break;
      case 'resolved':
        key = 'resolved';
        break;
      case 'rejected':
        key = 'rejected';
        break;
    }
    return adminStatusTone(key);
  }

  /** A decided row's outcome line, under its decision column. */
  protected outcomeLine(r: AdminVendorRequest): string {
    return r.status === 'rejected'
      ? $localize`:@@admin.requests.outcome.rejected:Rejected. The reason is in the audit log.`
      : $localize`:@@admin.requests.outcome.resolved:Resolved.`;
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
  protected rowLabel(r: AdminVendorRequest): string {
    const target = r.target?.name ?? this.targetFallbackLabel(r.target_type);
    const submitter = r.submitter_name?.trim() || r.submitter_email;
    return $localize`:@@admin.requests.row.label:Correction on ${target}:target: by ${submitter}:submitter:`;
  }

  /** Non-linked fallback label when the target row is missing (deleted/un-promoted). */
  protected targetFallbackLabel(type: AdminVendorRequest['target_type']): string {
    return type === 'product'
      ? $localize`:@@admin.requests.target.unknownProduct:Unknown product`
      : $localize`:@@admin.requests.target.unknownVendor:Unknown vendor`;
  }

  /** AECI-1948: the admin vendor page where the fix is made, or null when there is no
   *  vendor to open (the target is gone, or the product has no vendor). */
  protected adminRecordLink(r: AdminVendorRequest): string[] | null {
    return r.target && r.record_vendor ? ['/admin/vendors', r.record_vendor.id] : null;
  }

  /** True when no vendor owns the record, so AECi holds it and the fix is made in the
   *  review app, then promoted. A product with no vendor at all is AECi's too. */
  protected heldByAeci(r: AdminVendorRequest): boolean {
    return r.target !== null && !r.record_vendor?.held;
  }

  /** The public page, kept as a secondary link in the detail. */
  protected publicLink(r: AdminVendorRequest): string[] | null {
    if (!r.target) return null;
    return r.target_type === 'product' ? ['/products', r.target.slug] : ['/vendors', r.target.slug];
  }

  // ── Decisions ──────────────────────────────────────────────────────────────

  /** Resolve or reject through the confirm dialog. Success closes it, keeps the row
   *  with its outcome, decrements the badge for an `open` row and announces. A 422 or
   *  404 means another admin decided it first: close, reload without decrementing,
   *  since that admin's own decision already did. Anything else is a retryable failure
   *  in the dialog. */
  protected async decide(r: AdminVendorRequest, choice: RequestDecisionChoice): Promise<void> {
    if (this.pendingId()) return;
    const kind = choice.key as Decision;
    // `pending_requests` counts `open` corrections only. `isActionable` also admits
    // `in_review`, which the In review tab lists (AECI-1948) but the badge never
    // counted, and decrementing on one would walk the badge below the real backlog
    // until the next full visit to /admin.
    const wasOpen = r.status === 'open';
    this.formError.set(null);
    this.pendingId.set(r.id);
    try {
      const decided = await this.api.moderate(
        r.id,
        kind === 'reject'
          ? { action: 'reject', reason: choice.reason }
          : { action: 'resolve', ...(choice.reason ? { reason: choice.reason } : {}) },
      );
      if (wasOpen) this.summaryStore.decrement('requests');
      this.decidedOnClose = decided;
      this.pendingId.set(null);
      this.dialog().finish(
        kind === 'reject'
          ? $localize`:@@admin.requests.announce.rejected:Request rejected.`
          : $localize`:@@admin.requests.announce.resolved:Request resolved.`,
      );
    } catch (err) {
      this.pendingId.set(null);
      if (err instanceof HttpErrorResponse && (err.status === 422 || err.status === 404)) {
        this.dialog().finish(
          $localize`:@@admin.requests.announce.alreadyDecided:Already decided. The list has been reloaded.`,
          { reload: true },
        );
      } else {
        this.formError.set(
          $localize`:@@admin.requests.action.failed:Something went wrong. Please try again.`,
        );
        // The disabled confirm drops focus: move it to the refusal (AECI-1994).
        this.focusAfterRender(`request-${r.id}-error`);
      }
    }
  }

  private buildOptions(r: AdminVendorRequest): readonly RequestDecisionOption[] {
    const target = r.target?.name ?? this.targetFallbackLabel(r.target_type);
    return [
      {
        key: 'resolve',
        kind: 'accept',
        label: $localize`:@@admin.requests.resolve:Resolve`,
        formLabel: $localize`:@@admin.requests.form.resolve:Resolve the correction on ${target}:target:`,
        summary: $localize`:@@admin.requests.resolve.summaryEmailed:Resolve this once the listing is corrected, or nothing needed changing. The request is marked Resolved and its Linear issue, if it has one, moves to Done. The sender is emailed the outcome, with your note if you write one.`,
        note: {
          label: $localize`:@@admin.requests.resolve.noteLabel:Note to the sender (optional)`,
          hint: this.reasonHint,
        },
        confirmLabel: $localize`:@@admin.requests.resolve.confirm:Confirm resolve`,
        busyLabel: $localize`:@@admin.requests.resolving2:Resolving…`,
      },
      {
        key: 'reject',
        kind: 'decline',
        label: $localize`:@@admin.requests.reject:Reject`,
        formLabel: $localize`:@@admin.requests.form.reject:Reject the correction on ${target}:target:`,
        summary: $localize`:@@admin.requests.reject.summaryEmailed:The request is marked Rejected and its Linear issue, if it has one, moves to Canceled. The sender is emailed the outcome with your reason.`,
        confirmLabel: $localize`:@@admin.requests.reject.confirm:Confirm rejection`,
        busyLabel: $localize`:@@admin.requests.rejecting:Rejecting…`,
      },
    ];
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
