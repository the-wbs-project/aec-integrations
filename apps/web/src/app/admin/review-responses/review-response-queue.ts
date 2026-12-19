import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { QueueAccountFilter, injectQueueAccount } from '../reviews/queue-account-filter';

import {
  REVIEW_RESPONSE_DECISIONS,
  REVIEW_RESPONSE_REASON_MAX,
  reviewResponseDecisionsFor,
  type AdminReviewResponse,
  type DecideReviewResponseInput,
  type ReviewResponseDecision,
  type ReviewResponseStatus,
} from '@aeci/shared';

import { AdminSummaryStore } from '../admin-summary.store';
import {
  AdminDialogBody,
  AdminFormDialog,
  injectRefocus,
  type AdminFormDialogResult,
} from '../console/admin-form-dialog';
import { CONSOLE_FILTER } from '../console/console-filter';
import { CONSOLE_LABEL_CLASS, CONSOLE_PANEL_CLASS, CONSOLE_TABLE } from '../console/console-table';
import { AdminDangerAction } from '../console/danger-action';
import { AdminDisclosureButton } from '../console/disclosure-button';
import { adminStatusTone } from '../console/status-tones';
import {
  QUEUE_BODY_CLASS,
  QUEUE_DETAIL_GRID_CLASS,
  QUEUE_FACTS_CLASS,
  QUEUE_FAILED_CLASS,
  QUEUE_HELP_CLASS,
} from '../reviews/queue-classes';
import { queueFocusAfterRemoval } from '../reviews/queue-focus';
import { AdminReviewResponsesApi } from './admin-review-responses-api';
import { AecButton } from '../../shared/button/button';
import { Chip, type ConsoleChipTone } from '../../shared/chip/chip';
import { AecIcon } from '../../shared/icon/icon';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';

/** One request covers a launch-scale backlog. The API caps `perPage` at 100; we
 *  load the max and say so when the server reports more. */
const QUEUE_PAGE_SIZE = 100;

/** The two decisions that need a reason, and so open a form. */
type ReasonedDecision = Exclude<ReviewResponseDecision, 'approve'>;

/**
 * AECI-1177 / `ADMIN_PANEL_SPEC.md` §5.13 — the admin queue for vendor replies to
 * reviews, rendered in the `AdminShell` outlet at `/admin/review-responses`. A
 * sibling of `/admin/contests`: the same SSR-shell plus client-fetch shape and the
 * same pessimistic decisions.
 *
 * A reply is a vendor's public answer to one approved review of its product.
 * Nothing shows on the product page until AECi approves it (pre-moderation,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c ruling 1).
 *
 * ── THE BUTTONS COME FROM THE STATE MACHINE ─────────────────────────────────
 * `reviewResponseDecisionsFor(status)` (`@aeci/shared`) is the same table the API
 * enforces: Approve and Reject on a pending reply, Remove on a published one, and
 * nothing on any other status. The screen cannot offer a move the API refuses.
 *
 * ── A REASON IS REQUIRED FOR REJECT AND REMOVE ──────────────────────────────
 * The vendor sees it in the portal (ruling 7). The API refuses an empty reason
 * with `400`, so the form requires one too and says so before it submits.
 *
 * ── REMOVE ASKS FOR A SECOND, DELIBERATE CONFIRM ────────────────────────────
 * A removal is final: the vendor can never reply to that review again (§11c.6).
 * Ruling 2026-10-02 keeps it final and adds a confirm step. Submitting the remove
 * form with a reason does not send anything. It locks the reason and shows a
 * confirm group that says what removal does, with "Remove permanently", "Edit the
 * reason" and "Cancel". Only "Remove permanently" sends the `PATCH`. Focus moves
 * to the group, which is labelled and described by its own text, so a screen
 * reader hears the warning before any button. Both reason forms are the shared
 * danger form (`admin/console/danger-action.ts`, AECI-2104), embedded in the
 * queue's one `AdminFormDialog` since AECI-2549 (the Detached-Form Rule). The row
 * keeps only the openers. A refused write stays in the dialog with its alert.
 *
 * ── THE BADGE ───────────────────────────────────────────────────────────────
 * `pending_review_responses` counts `status = 'pending'`. A successful approve or
 * reject decrements it. A remove does not, because a published reply was never in
 * the count. A `409 REVIEW_RESPONSE_WRONG_STATE` does not either: someone else
 * moved the row first (another admin, or the vendor editing or withdrawing it),
 * and the next full visit re-seeds the count.
 *
 * ── THE TABLE (AECI-2102, mock-up 14) ───────────────────────────────────────
 * One console table row per reply: product, vendor, author, last change and
 * status. The review, the reply and the decision sit in the row's expanded
 * detail. After a decision removes a row, focus moves to the disclosure of the
 * row that took its place, or to the queue heading when none is left. A failed
 * Approve moves focus to the row's alert.
 */
@Component({
  selector: 'aec-review-response-queue',
  imports: [
    AdminDangerAction,
    AdminDialogBody,
    AdminDisclosureButton,
    AdminFormDialog,
    AecButton,
    AecIcon,
    Chip,
    DatePipe,
    QueueAccountFilter,
    RouterLink,
  ],
  templateUrl: './review-response-queue.html',
})
export class ReviewResponseQueue {
  private readonly api = inject(AdminReviewResponsesApi);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();
  private readonly dialog = viewChild.required(AdminFormDialog);

  protected readonly reasonMax = REVIEW_RESPONSE_REASON_MAX;

  /** The reason forms' words. The reason is natively capped at `reasonMax`. The
   *  remove step's body names the vendor, so it is a template in the dialog. */
  protected readonly copy = {
    reject: $localize`:@@admin.replies.reject:Reject`,
    remove: $localize`:@@admin.replies.remove:Remove from the page`,
    rejectLabel: $localize`:@@admin.replies.reason.label.reject:Why you are rejecting it (required)`,
    removeLabel: $localize`:@@admin.replies.reason.label.remove:Why you are removing it (required)`,
    reasonHelp: $localize`:@@admin.replies.reason.help:Shown to the vendor in its portal. Name the guideline the reply breaks, so the vendor knows what to change.`,
    missing: $localize`:@@admin.replies.reason.missing:Write a reason before you confirm.`,
    rejectConfirm: $localize`:@@admin.replies.reject.confirm:Confirm rejection`,
    saving: $localize`:@@admin.replies.saving:Saving…`,
    removeContinue: $localize`:@@admin.replies.remove.continue:Continue to removal`,
    removeTitle: $localize`:@@admin.replies.removeConfirm.title:Remove this reply permanently?`,
    removeEdit: $localize`:@@admin.replies.removeConfirm.edit:Edit the reason`,
    removeConfirm: $localize`:@@admin.replies.removeConfirm.confirm:Remove permanently`,
    removing: $localize`:@@admin.replies.removing:Removing…`,
    cancel: $localize`:@@admin.replies.cancel:Cancel`,
    dialogRejectTitle: $localize`:@@admin.replies.dialog.reject.title:Reject this reply`,
    dialogRemoveTitle: $localize`:@@admin.replies.dialog.remove.title:Remove this reply from the page`,
  } as const;

  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly f = CONSOLE_FILTER;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly detailGridClass = QUEUE_DETAIL_GRID_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  protected readonly factsClass = QUEUE_FACTS_CLASS;
  protected readonly helpClass = QUEUE_HELP_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  /** The table's columns, for the detail cell's `colspan`. */
  protected readonly columnCount = 6;
  /** Ids of the rows whose detail is open. */
  private readonly openIds = signal<ReadonlySet<string>>(new Set());

  /** The loaded replies, in server order (oldest first). */
  private readonly replies = signal<readonly AdminReviewResponse[]>([]);
  /** Rows matching the current filter, as the server reports it. */
  protected readonly total = signal(0);

  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);

  /** Id of the reply whose decision is in flight (disables its buttons). */
  protected readonly pendingActionId = signal<string | null>(null);
  /** Which decision is in flight on `pendingActionId` (AECI-2104). A form's busy
   *  label and its hidden status speak only for its own decision, so an Approve
   *  pressed while a reason form is open never reads as that form's action. */
  private readonly pendingDecision = signal<ReviewResponseDecision | null>(null);

  /** The decision `action` is the one in flight on row `id`. */
  protected busyWith(id: string, action: ReviewResponseDecision): boolean {
    return this.pendingActionId() === id && this.pendingDecision() === action;
  }
  /** The reply and decision the dialog shows. Kept until `(closed)`, so the
   *  dialog's content does not vanish while it closes (AECI-2549). */
  protected readonly dialogId = signal<string | null>(null);
  protected readonly dialogMode = signal<ReasonedDecision | null>(null);
  protected readonly dialogRow = computed(
    () => this.replies().find((r) => r.id === this.dialogId()) ?? null,
  );
  protected readonly dialogTitle = computed(() =>
    this.dialogMode() === 'remove' ? this.copy.dialogRemoveTitle : this.copy.dialogRejectTitle,
  );
  /** The dialog's decision is running: nothing closes it. */
  protected readonly dialogBusy = computed(() => {
    const id = this.dialogId();
    const mode = this.dialogMode();
    return id !== null && mode !== null && this.busyWith(id, mode);
  });
  /** The dialog's refusal, shown in its danger form. */
  protected readonly formError = signal<string | null>(null);
  /** The decided row, dropped once the dialog has closed. */
  private decidedOnClose: string | null = null;
  /** Id and message of the reply whose last decision failed (inline alert). */
  protected readonly failedActionId = signal<string | null>(null);
  protected readonly failedActionMessage = signal('');
  /** The one polite live region. Rows vanish on success, so the outcome is
   *  announced here, and it stays visible so a sighted operator sees it too. */
  protected readonly liveMessage = signal('');

  protected readonly statusFilter = signal<ReviewResponseStatus>('pending');

  protected readonly statusOptions: ReadonlyArray<{ key: ReviewResponseStatus; label: string }> = [
    { key: 'pending', label: $localize`:@@admin.replies.filter.pending:Pending` },
    { key: 'published', label: $localize`:@@admin.replies.filter.published:Published` },
    { key: 'rejected', label: $localize`:@@admin.replies.filter.rejected:Rejected` },
    { key: 'withdrawn', label: $localize`:@@admin.replies.filter.withdrawn:Withdrawn` },
    { key: 'removed', label: $localize`:@@admin.replies.filter.removed:Removed` },
  ];

  protected readonly visibleReplies = computed(() => this.replies());
  protected readonly loadedCount = computed(() => this.replies().length);
  protected readonly truncated = computed(() => this.total() > this.replies().length);

  /** AECI-1949: `?account=` narrows the queue to one person, as on `/admin/dmca`. */
  protected readonly account = injectQueueAccount();
  /** The filtered person's address, off a loaded row. */
  protected readonly accountEmail = computed(() => {
    const id = this.account();
    return id
      ? (this.replies().find((r) => r.author_profile_id === id)?.author_email ?? null)
      : null;
  });
  /** The account the last load asked for, so the effect reloads only on a change. */
  private loadedAccount: string | null | undefined = undefined;

  constructor() {
    afterNextRender(() => {
      void this.load();
    });
    // A changed `?account=` (the filter bar's Clear, Back) reloads the list.
    effect(() => {
      const account = this.account();
      untracked(() => {
        if (this.loadedAccount !== undefined && account !== this.loadedAccount) {
          void this.load();
        }
      });
    });
  }

  private async load(): Promise<void> {
    this.loadFailed.set(false);
    this.loading.set(true);
    const account = this.account();
    this.loadedAccount = account;
    try {
      const res = await this.api.listReplies({
        status: this.statusFilter(),
        ...(account ? { account_id: account } : {}),
        page: 1,
        perPage: QUEUE_PAGE_SIZE,
      });
      this.replies.set(res.data);
      this.total.set(res.total);
    } catch {
      this.loadFailed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  protected retry(): void {
    void this.load();
  }

  protected setStatus(status: ReviewResponseStatus): void {
    if (this.statusFilter() === status) return;
    this.statusFilter.set(status);
    this.failedActionId.set(null);
    void this.load();
  }

  // ── Display ──────────────────────────────────────────────────────────────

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
  protected rowLabel(r: AdminReviewResponse): string {
    const vendor = r.vendor.name;
    const product = r.product.name;
    return $localize`:@@admin.replies.row.label:Reply from ${vendor}:vendor: on ${product}:product:`;
  }

  /** The chip tone for a reply status. Exhaustive: a new status fails to compile. */
  protected statusTone(status: ReviewResponseStatus): ConsoleChipTone {
    switch (status) {
      case 'pending':
        return adminStatusTone('pending');
      case 'published':
        return adminStatusTone('published');
      case 'rejected':
        return adminStatusTone('rejected');
      case 'withdrawn':
        return adminStatusTone('withdrawn');
      case 'removed':
        return adminStatusTone('removed');
    }
  }

  protected statusLabel(status: ReviewResponseStatus): string {
    return this.statusOptions.find((o) => o.key === status)?.label ?? status;
  }

  protected reviewStatusLabel(status: AdminReviewResponse['review']['status']): string {
    switch (status) {
      case 'approved':
        return $localize`:@@admin.replies.review.status.approved:Approved`;
      case 'pending':
        return $localize`:@@admin.replies.review.status.pending:Pending`;
      case 'rejected':
        return $localize`:@@admin.replies.review.status.rejected:Rejected`;
      case 'archived':
        return $localize`:@@admin.replies.review.status.archived:Archived`;
      case 'removed':
        return $localize`:@@admin.replies.review.status.removed:Removed`;
      case 'withdrawn':
        return $localize`:@@admin.replies.review.status.withdrawn:Withdrawn`;
    }
  }

  /** The decisions this reply's status allows, from the shared state machine. */
  protected decisionsFor(r: AdminReviewResponse): readonly ReviewResponseDecision[] {
    return reviewResponseDecisionsFor(r.status);
  }

  /** AECI-2232: approve is refused while the author is banned, so it is not offered. */
  protected canApprove(r: AdminReviewResponse): boolean {
    return !r.author_banned && this.decisionsFor(r).includes('approve');
  }

  /** A pending item whose approve is held back because its author is banned. */
  protected approveRefused(r: AdminReviewResponse): boolean {
    return Boolean(r.author_banned) && this.decisionsFor(r).includes('approve');
  }

  /** The tone of the "Banned" chip beside a banned author (AECI-2232). */
  protected readonly bannedTone = adminStatusTone('banned');

  protected canReject(r: AdminReviewResponse): boolean {
    return this.decisionsFor(r).includes('reject');
  }

  protected canRemove(r: AdminReviewResponse): boolean {
    return this.decisionsFor(r).includes('remove');
  }

  /** §11c.11: the reply will not render even if approved. */
  protected wontRender(r: AdminReviewResponse): boolean {
    return r.review.status !== 'approved' || !r.vendor_owns_product;
  }

  // ── Decisions ────────────────────────────────────────────────────────────

  /** A row's Reject or Remove: open the dialog. Runs in the opener's click, never
   *  an effect (NG0602). */
  protected openForm(id: string, mode: ReasonedDecision): void {
    this.failedActionId.set(null);
    this.formError.set(null);
    this.decidedOnClose = null;
    this.dialogId.set(id);
    this.dialogMode.set(mode);
    this.dialog().open();
  }

  /**
   * The dialog has closed, so the page is visible again (AECI-2126). A decided row
   * leaves now and the region announces. After a lost race or a vendor edit the
   * list reloads first. Cancel leaves focus on the opener, which the dialog restores.
   */
  protected async onDialogClosed(result: AdminFormDialogResult): Promise<void> {
    const id = this.dialogId();
    const mode = this.dialogMode();
    const decided = this.decidedOnClose;
    this.decidedOnClose = null;
    this.dialogId.set(null);
    this.dialogMode.set(null);
    this.formError.set(null);
    if (result.message) this.liveMessage.set(result.message);
    if (decided) {
      this.removeRow(decided);
      return;
    }
    if (result.reload) await this.load();
    if (id && mode) this.refocus([`reply-${id}-${mode}`, 'admin-replies-heading']);
  }

  /** Approve, the one decision without a form. */
  protected async approve(id: string): Promise<void> {
    if (this.pendingActionId()) return;
    const row = this.replies().find((r) => r.id === id);
    if (!row) return;
    const counted = row.status === 'pending';
    this.failedActionId.set(null);
    this.pendingActionId.set(id);
    this.pendingDecision.set('approve');
    try {
      await this.api.decide(id, { decision: 'approve', expected_updated_at: row.updated_at });
      this.removeRow(id);
      if (counted) this.summaryStore.decrement('reviewResponses');
      this.liveMessage.set(announcement('approve'));
    } catch (err) {
      const stale = staleMessage(err);
      if (stale) {
        this.liveMessage.set(stale);
        void this.load();
      } else {
        this.failedActionId.set(id);
        this.failedActionMessage.set(failedMessage());
        this.focusAfterRender(`reply-${id}-failed`);
      }
    } finally {
      this.clearPending();
    }
  }

  /** The danger form checked the reason. For Remove, this is step two's press.
   *  Parent contract (§5.0d): the error clears and busy sets, both synchronously. */
  protected async decide(decision: ReasonedDecision, reason: string): Promise<void> {
    const row = this.dialogRow();
    if (!row || this.pendingActionId()) return;
    // Read before the row is dropped: only a pending reply is in the count.
    const counted =
      row.status === 'pending' && REVIEW_RESPONSE_DECISIONS[decision].from === 'pending';
    const input: DecideReviewResponseInput = {
      decision,
      reason,
      expected_updated_at: row.updated_at,
    };
    this.formError.set(null);
    this.pendingActionId.set(row.id);
    this.pendingDecision.set(decision);
    try {
      await this.api.decide(row.id, input);
      this.clearPending();
      if (counted) this.summaryStore.decrement('reviewResponses');
      this.decidedOnClose = row.id;
      this.dialog().finish(announcement(decision));
    } catch (err) {
      this.clearPending();
      const stale = staleMessage(err);
      if (stale) {
        this.dialog().finish(stale, { reload: true });
        return;
      }
      this.formError.set(failedMessage());
    }
  }

  private clearPending(): void {
    this.pendingActionId.set(null);
    this.pendingDecision.set(null);
  }

  /** Focus an element of this queue once the next render lands: by id, or by a
   *  selector when the id is not known. */
  private focusAfterRender(elementId: string | undefined, selector?: string): void {
    const query = selector ?? `[id="${elementId}"]`;
    afterNextRender(
      { write: () => this.host.nativeElement.querySelector<HTMLElement>(query)?.focus() },
      { injector: this.injector },
    );
  }

  /** Drop a decided row, then move focus by the queues' one rule
   *  (`queueFocusAfterRemoval`): the row that took its place, the heading, or
   *  nowhere when the row was not on screen. */
  private removeRow(id: string): void {
    const index = this.replies().findIndex((r) => r.id === id);
    this.replies.update((list) => list.filter((r) => r.id !== id));
    this.total.update((n) => Math.max(0, n - 1));
    const target = queueFocusAfterRemoval(index, 1, 1, this.replies());
    if (target.kind === 'none') return;
    this.focusAfterRender(
      target.kind === 'heading' ? 'admin-replies-heading' : undefined,
      target.kind === 'row' ? `[aria-controls="reply-${target.row.id}-detail"]` : undefined,
    );
  }
}

function announcement(decision: ReviewResponseDecision): string {
  switch (decision) {
    case 'approve':
      return $localize`:@@admin.replies.announce.approved:Reply approved. It now shows under the review on the product page.`;
    case 'reject':
      return $localize`:@@admin.replies.announce.rejected:Reply rejected. The vendor can see your reason and resubmit.`;
    case 'remove':
      return $localize`:@@admin.replies.announce.removed:Reply removed from the product page. The vendor can see your reason and cannot reply to that review again.`;
  }
}

/**
 * A `409` that means the card is out of date, as the announcement to make, or null.
 * `REVIEW_RESPONSE_CHANGED`: the vendor edited or resubmitted the reply after the
 * load, so the list reloads and shows the new text before anyone decides on it.
 * `REVIEW_RESPONSE_WRONG_STATE`: someone else moved the reply first, so the list
 * reloads and shows the state that won. Anything else is a retryable failure.
 */
function staleMessage(err: unknown): string | null {
  switch (apiErrorCode(err)) {
    case 'REVIEW_RESPONSE_CHANGED':
      return $localize`:@@admin.replies.announce.vendorChanged:The vendor changed this reply. Read the new version before deciding.`;
    case 'REVIEW_RESPONSE_WRONG_STATE':
      return $localize`:@@admin.replies.announce.alreadyChanged:Already changed. That reply was decided, edited or withdrawn before your decision reached it, so the list has been reloaded.`;
    default:
      return null;
  }
}

function failedMessage(): string {
  return $localize`:@@admin.replies.action.failed:Something went wrong. Nothing was changed. Please try again.`;
}

/** The `code` from the API's `{ error: { code } }` envelope, or `null`. */
function apiErrorCode(err: unknown): string | null {
  if (!(err instanceof HttpErrorResponse)) return null;
  const inner = (err.error as { error?: { code?: unknown } } | null | undefined)?.error;
  return typeof inner?.code === 'string' ? inner.code : null;
}
