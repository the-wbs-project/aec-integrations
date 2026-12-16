import { DOCUMENT, DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { ADMIN_REASON_MAX, isHttpsUrl } from '@aeci/shared';
import type {
  AdminContest,
  AdminDecideContestInput,
  ContestDecision,
  ContestProtestDecision,
  ContestProtestStatus,
  ContestRoute,
  ContestStatus,
  ListAdminContestsQuery,
} from '@aeci/shared';

import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { mechanismKindLabel } from '../../search/mechanism-labels';
import {
  contestFieldLabel,
  contestStatusLabel,
} from '../../vendor/components/vendor-contest-labels';
import { AdminSummaryStore } from '../admin-summary.store';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';
import { CONSOLE_FILTER } from '../console/console-filter';
import { CONSOLE_LABEL_CLASS, CONSOLE_TABLE } from '../console/console-table';
import { AdminDangerAction } from '../console/danger-action';
import { AdminDisclosureButton } from '../console/disclosure-button';
import { adminStatusTone, type AdminStatusKey } from '../console/status-tones';
import {
  QUEUE_BODY_CLASS,
  QUEUE_DETAIL_GRID_CLASS,
  QUEUE_FACTS_CLASS,
  QUEUE_FAILED_CLASS,
  QUEUE_FORM_CLASS,
  QUEUE_HELP_CLASS,
} from '../reviews/queue-classes';
import { queueFocusAfterRemoval } from '../reviews/queue-focus';
import { AdminContestsApi } from './admin-contests-api';
import { AdminPairRights } from './admin-pair-rights';
import { AecButton } from '../../shared/button/button';
import { Chip, type ConsoleChipTone } from '../../shared/chip/chip';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AecIcon } from '../../shared/icon/icon';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';

/** One request covers a launch-scale backlog. The API caps `perPage` at 100; we
 *  load the max and say so when the server reports more. */
const QUEUE_PAGE_SIZE = 100;

/**
 * AECI-1008 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b — the admin queue for
 * integration field contests, rendered in the `AdminShell` outlet at
 * `/admin/contests`. A sibling of `/admin/claims`: the same SSR-shell plus
 * client-fetch shape, the same pessimistic inline decision forms.
 *
 * A contest is one seated vendor saying one field of an integration is wrong. The
 * row carries the value on record, the proposed value and the vendor's reason.
 * This screen decides the rows routed to AECi (`routed_to = 'aeci'`).
 *
 * ── ACCEPT WRITES NO CATALOG DATA ───────────────────────────────────────────
 * The catalog is curated upstream and arrives through promote, so a value written
 * here would be undone by the next promote. Accept records the decision and the
 * API files a `REVIEW - ` Linear issue after commit (playbook AECI-1025). The
 * Accept control says so in plain words, because "accepted" otherwise reads as
 * "the page is fixed". An accepted row shows the issue link, or "Linear issue
 * pending" until the post-commit filing (or the §6.7 sweep) lands it.
 *
 * ── OWNER-ROUTED ROWS ARE READ-ONLY ─────────────────────────────────────────
 * The "Decided by" filter can show owner-routed rows so an operator can see a
 * dispute. They render "With the owner" and carry no decision buttons: the PATCH
 * refuses them with `409 CONTEST_ROUTED_TO_OWNER`, and two deciders on one row is
 * how a contest gets accepted twice with two values.
 *
 * ── PROTESTS (AECI-1009 / §11b.12) ──────────────────────────────────────────
 * A Contests / Protests switch. Protests lists rows by `protest_status` and shows
 * both sides in full: the contest, the owner's note (or 30 days of silence), the
 * submitter's case and links, and the owner's one reply or its due date. The
 * decision is "Agree with the submitter" or "Agree with the owner", with a
 * REQUIRED note. It is advice: it changes nothing on the listing and files no
 * Linear issue, and the form says so. The owner's reply date does not block it.
 *
 * ── THE BADGE ───────────────────────────────────────────────────────────────
 * `pending_contests` counts open AECi-routed rows, a different table from the
 * other Operations queues, so the Operations sum stays honest. A successful
 * decision on an open AECi row decrements it. A `409 CONTEST_NOT_OPEN` does not:
 * the row was closed by someone else (another admin, or the vendor withdrawing),
 * and, as on `/admin/claims`, the next full visit re-seeds the count.
 *
 * ── THE TABLE (AECI-2102, mock-up 14) ───────────────────────────────────────
 * One console table row per change request: the integration, the field, who
 * filed it, when, and its status. The values, the reason, the appeal and the
 * decision openers sit in the row's expanded detail.
 *
 * ── THE DIALOG (AECI-2549) ──────────────────────────────────────────────────
 * Accept, Decline and the two appeal answers open in the section's one
 * `AdminFormDialog` (`DESIGN.md` "The Detached-Form Rule"), outside the rows, so
 * a reload cannot destroy it mid-write. Decline is the shared danger form in its
 * `embedded` mode. The dialog keeps a snapshot of its row until `(closed)`. A
 * refusal stays in the dialog and focuses its alert. Once a decision closes the
 * dialog, the page's region announces, the row goes, and focus moves to the
 * disclosure of the row that took its place, or to the queue heading when none is
 * left. A lost race closes the dialog and reloads the list.
 */
@Component({
  selector: 'aec-contest-queue',
  imports: [
    AdminDangerAction,
    AdminDialogBody,
    AdminFormDialog,
    AdminPairRights,
    AdminDisclosureButton,
    AecButton,
    AecFormSubmit,
    AecIcon,
    Chip,
    DatePipe,
    NewTabIcon,
    RouterLink,
  ],
  templateUrl: './contest-queue.html',
})
export class ContestQueue {
  private readonly api = inject(AdminContestsApi);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();
  private readonly dialog = viewChild.required(AdminFormDialog);

  protected readonly t = CONSOLE_TABLE;
  protected readonly f = CONSOLE_FILTER;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly detailGridClass = QUEUE_DETAIL_GRID_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  protected readonly factsClass = QUEUE_FACTS_CLASS;
  protected readonly helpClass = QUEUE_HELP_CLASS;
  protected readonly formClass = QUEUE_FORM_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  /** The table's columns, for the detail cell's `colspan`. */
  protected readonly columnCount = 6;
  /** Ids of the rows whose detail is open. */
  private readonly openIds = signal<ReadonlySet<string>>(new Set());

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
  protected rowLabel(c: AdminContest): string {
    const pair = this.pairLabel(c);
    const field = this.fieldLabel(c.field);
    const vendor = c.submitter_vendor.name;
    return $localize`:@@admin.contests.row.label:Change request on ${pair}:pair:, ${field}:field:, filed by ${vendor}:vendor:`;
  }

  protected tone(key: AdminStatusKey): ConsoleChipTone {
    return adminStatusTone(key);
  }

  /** The chip tone for a contest status. Exhaustive: a new status fails to compile. */
  protected statusTone(status: ContestStatus): ConsoleChipTone {
    switch (status) {
      case 'open':
        return adminStatusTone('open');
      case 'accepted':
        return adminStatusTone('accepted');
      case 'declined':
        return adminStatusTone('declined');
      case 'withdrawn':
        return adminStatusTone('withdrawn');
    }
  }

  /** The chip tone for an appeal status. Exhaustive: a new status fails to compile. */
  protected protestTone(status: ContestProtestStatus): ConsoleChipTone {
    switch (status) {
      case 'open':
        return adminStatusTone('open');
      case 'upheld':
        return adminStatusTone('agreedWithSubmitter');
      case 'rejected':
        return adminStatusTone('agreedWithOwner');
      case 'withdrawn':
        return adminStatusTone('withdrawn');
    }
  }

  /** The loaded contests, in server order (newest first). */
  private readonly contests = signal<readonly AdminContest[]>([]);
  /** Rows matching the current filters, as the server reports it. */
  protected readonly total = signal(0);

  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);

  /** Id of the contest whose decision is in flight. The dialog cannot close meanwhile. */
  protected readonly pendingActionId = signal<string | null>(null);
  /** The row and decision the dialog shows. A snapshot, kept until `(closed)`, so the
   *  dialog's content does not vanish while it closes. */
  protected readonly dialogFor = signal<{
    readonly row: AdminContest;
    readonly mode: ContestDecision | ContestProtestDecision;
  } | null>(null);
  /** The contest a decision removed, dropped once the dialog has closed. */
  private decidedId: string | null = null;
  /** The dialog's title, by the decision it records. */
  protected readonly dialogTitle = computed(() => {
    switch (this.dialogFor()?.mode) {
      case 'accept':
        return $localize`:@@admin.contests.dialog.accept:Accept the change request`;
      case 'decline':
        return $localize`:@@admin.contests.dialog.decline:Decline the change request`;
      case 'uphold':
        return $localize`:@@admin.contests.dialog.uphold:Agree with the submitter`;
      case 'reject':
        return $localize`:@@admin.contests.dialog.reject:Agree with the owner`;
      default:
        return '';
    }
  });
  /** The decision note. Shown to the submitting vendor, and on accept also copied
   *  into the Linear issue. */
  protected readonly formText = signal('');
  /**
   * AECI-1191: an accept that changes a vendor-held value needs a note. The list
   * says so per row (`accept_note_required`); `noteForcedId` covers a row that
   * became claimed after the list loaded, which the API answers with a 400.
   */
  protected readonly noteForcedId = signal<string | null>(null);
  protected readonly noteMissing = signal(false);
  /** AECI-1159: AECi's own note on an accept. Kept in the audit row, never shown to
   *  a vendor. */
  protected readonly internalNote = signal('');
  protected readonly internalNoteMax = ADMIN_REASON_MAX;
  /** Decline's reason is optional and natively capped, as before. */
  protected readonly declineMax = 2000;
  /** Decline's words (AECI-2104: the shared danger form). */
  protected readonly declineCopy = {
    opener: $localize`:@@admin.contests.decline:Decline`,
    label: $localize`:@@admin.contests.decline.label:Why you are declining (recommended)`,
    help: $localize`:@@admin.contests.decline.help:Shown to the vendor that filed the contest. A reason tells them what evidence would change the answer.`,
    confirm: $localize`:@@admin.contests.decline.confirm:Confirm decline`,
    busy: $localize`:@@admin.contests.declining:Declining…`,
    cancel: $localize`:@@admin.contests.form.cancel2:Cancel`,
  } as const;
  /**
   * AECI-1628: an accept that writes a vendor-held field here is shown publicly as AECi's
   * correction, so it names where AECi read the value. The list says so per row
   * (`accept_source_required`); `sourceForcedId` covers a row that became claimed after
   * the list loaded, which the API answers with a 400 on `sourceUrl`.
   */
  protected readonly sourceUrl = signal('');
  protected readonly sourceForcedId = signal<string | null>(null);
  /** Why the source field is refused: empty, or not an https link. */
  protected readonly sourceProblem = signal<'missing' | 'invalid' | null>(null);
  /** The dialog's refusal for the last decision, shown inside it. */
  protected readonly formError = signal<string | null>(null);
  /** The page's one polite live region. Rows vanish on success, so the outcome is
   *  announced here once the dialog has closed. */
  protected readonly liveMessage = signal('');

  protected readonly statusFilter = signal<ContestStatus>('open');
  protected readonly routeFilter = signal<ContestRoute>('aeci');
  /** AECI-1009: which list the screen shows. */
  protected readonly view = signal<'contests' | 'protests'>('contests');
  protected readonly protestFilter = signal<ContestProtestStatus>('open');

  protected readonly viewOptions: ReadonlyArray<{ key: 'contests' | 'protests'; label: string }> = [
    { key: 'contests', label: $localize`:@@admin.contests.view.contests:Change requests` },
    { key: 'protests', label: $localize`:@@admin.contests.view.protests:Appeals` },
  ];

  protected readonly protestOptions: ReadonlyArray<{ key: ContestProtestStatus; label: string }> = [
    { key: 'open', label: $localize`:@@admin.contests.protest.filter.open:Open` },
    {
      key: 'upheld',
      label: $localize`:@@admin.contests.protest.filter.upheld:Agreed with the submitter`,
    },
    {
      key: 'rejected',
      label: $localize`:@@admin.contests.protest.filter.rejected:Agreed with the owner`,
    },
    { key: 'withdrawn', label: $localize`:@@admin.contests.protest.filter.withdrawn:Withdrawn` },
  ];

  protected readonly statusOptions: ReadonlyArray<{ key: ContestStatus; label: string }> = [
    { key: 'open', label: $localize`:@@admin.contests.filter.status.open:Open` },
    { key: 'accepted', label: $localize`:@@admin.contests.filter.status.accepted:Accepted` },
    { key: 'declined', label: $localize`:@@admin.contests.filter.status.declined:Declined` },
    { key: 'withdrawn', label: $localize`:@@admin.contests.filter.status.withdrawn:Withdrawn` },
  ];

  protected readonly routeOptions: ReadonlyArray<{ key: ContestRoute; label: string }> = [
    { key: 'aeci', label: $localize`:@@admin.contests.filter.route.aeci:AEC Integrations` },
    { key: 'owner', label: $localize`:@@admin.contests.filter.route.owner:The owner` },
  ];

  protected readonly visibleContests = computed(() => this.contests());
  protected readonly loadedCount = computed(() => this.contests().length);
  protected readonly truncated = computed(() => this.total() > this.contests().length);

  constructor() {
    afterNextRender(() => {
      void this.load();
    });
  }

  private async load(): Promise<void> {
    this.loadFailed.set(false);
    this.loading.set(true);
    const query: Partial<ListAdminContestsQuery> =
      this.view() === 'protests'
        ? { protest_status: this.protestFilter(), page: 1, perPage: QUEUE_PAGE_SIZE }
        : {
            status: this.statusFilter(),
            routed_to: this.routeFilter(),
            page: 1,
            perPage: QUEUE_PAGE_SIZE,
          };
    try {
      const res = await this.api.listContests(query);
      this.contests.set(res.data);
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

  protected setStatus(status: ContestStatus): void {
    if (this.statusFilter() === status) return;
    this.statusFilter.set(status);
    void this.load();
  }

  protected setView(view: 'contests' | 'protests'): void {
    if (this.view() === view) return;
    this.view.set(view);
    void this.load();
  }

  protected setProtestFilter(status: ContestProtestStatus): void {
    if (this.protestFilter() === status) return;
    this.protestFilter.set(status);
    void this.load();
  }

  protected setRoute(route: ContestRoute): void {
    if (this.routeFilter() === route) return;
    this.routeFilter.set(route);
    void this.load();
  }

  /** Open rows AECi decides: AECi-routed ones, and stranded owner-routed ones. */
  protected isActionable(c: AdminContest): boolean {
    return c.status === 'open' && (c.routed_to === 'aeci' || this.isStranded(c));
  }

  /**
   * An owner-routed row whose owner vendor was deleted (`owner_vendor` is null). No
   * vendor can decide it any more, so AECi does (AECI-1005).
   */
  protected isStranded(c: AdminContest): boolean {
    return c.routed_to === 'owner' && c.owner_vendor === null;
  }

  // ── Display ──────────────────────────────────────────────────────────────

  protected readonly fieldLabel = contestFieldLabel;
  protected readonly statusLabel = contestStatusLabel;

  /** The pair, as the heading names it. */
  protected pairLabel(c: AdminContest): string {
    const a = c.integration.source_product.name;
    const b = c.integration.target_product.name;
    return $localize`:@@admin.contests.pair:${a}:a: and ${b}:b:`;
  }

  /**
   * One value, as an operator reads it. Values arrive in STORAGE form: `direction`
   * is `a_to_b | b_to_a | both` with A the source product, and `owner` is a vendor
   * id whose name the server sends as the label.
   */
  protected valueDisplay(c: AdminContest, which: 'current' | 'proposed' | 'live'): string {
    const value =
      which === 'current' ? c.current_value : which === 'live' ? c.live_value : c.proposed_value;
    const label =
      which === 'current' ? c.current_label : which === 'live' ? c.live_label : c.proposed_label;
    if (c.field === 'owner') {
      if (value === null) {
        return which !== 'proposed'
          ? $localize`:@@admin.contests.owner.noneOnRecord:No owner on record`
          : $localize`:@@admin.contests.owner.neither:Neither endpoint vendor`;
      }
      return label ?? value;
    }
    if (value === null || value === '') {
      return $localize`:@@admin.contests.value.none:Not on record`;
    }
    if (c.field === 'mechanism_kind') return mechanismKindLabel(value) || value;
    if (c.field === 'direction') {
      const a = c.integration.source_product.name;
      const b = c.integration.target_product.name;
      switch (value) {
        case 'a_to_b':
          return $localize`:@@admin.contests.direction.aToB:${a}:from: sends to ${b}:to:`;
        case 'b_to_a':
          return $localize`:@@admin.contests.direction.bToA:${b}:from: sends to ${a}:to:`;
        case 'both':
          return $localize`:@@admin.contests.direction.both:Syncs both ways`;
      }
    }
    return value;
  }

  /**
   * Whether the field's live value moved since the contest was filed (AECI-1006).
   * Only an open contest shows it: on a closed one the difference is history, not
   * a reason to act. `live_value` is `undefined` from a pre-AECI-1006 API, which
   * reads as "no difference".
   */
  protected liveDiffers(c: AdminContest): boolean {
    return c.status === 'open' && c.live_value !== undefined && c.live_value !== c.current_value;
  }

  /** The vendor on file said the row is not its own (AECI-1225): an `owner` contest
   *  whose submitter is the owner snapshot. Filed by and Offered by would repeat it. */
  protected isSelfDisclaim(c: AdminContest): boolean {
    return c.field === 'owner' && c.owner_vendor?.id === c.submitter_vendor.id;
  }

  /** The owner snapshot taken at submit, or the plain absence of one. */
  protected ownerName(c: AdminContest): string {
    return (
      c.owner_vendor?.name || $localize`:@@admin.contests.owner.noneOnRecord2:No owner on record`
    );
  }

  /** Relative age. Browser-only: the list is empty during SSR. */
  protected age(createdAt: string): string {
    const minutes = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 60_000));
    if (minutes < 60) return $localize`:@@admin.contests.age.minutes:${minutes}:COUNT: min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return $localize`:@@admin.contests.age.hours:${hours}:COUNT: h`;
    const days = Math.floor(hours / 24);
    return $localize`:@@admin.contests.age.days:${days}:COUNT: d`;
  }

  // ── Decisions ────────────────────────────────────────────────────────────

  protected acceptNoteRequired(c: AdminContest): boolean {
    return c.accept_note_required || this.noteForcedId() === c.id;
  }

  protected acceptSourceRequired(c: AdminContest): boolean {
    return c.accept_source_required || this.sourceForcedId() === c.id;
  }

  /**
   * A row's opener: open the dialog on this decision. Runs in the click handler,
   * never an effect (NG0602). The dialog opens on its title.
   */
  protected openDialog(row: AdminContest, mode: ContestDecision | ContestProtestDecision): void {
    if (this.pendingActionId()) return;
    this.resetForm();
    this.decidedId = null;
    this.dialogFor.set({ row, mode });
    this.dialog().open();
  }

  /** The id of a row's opener for a decision. */
  protected openerId(id: string, mode: ContestDecision | ContestProtestDecision): string {
    return mode === 'accept' || mode === 'decline'
      ? `contest-${id}-${mode}-open`
      : `contest-${id}-protest-${mode}-open`;
  }

  /**
   * The dialog has closed, so the page is visible again (AECI-2126). The region
   * announces, a decided row goes and focus moves by the queues' one rule. After a
   * lost race the list reloads first. A Cancel leaves focus on the opener, which
   * the CDK restores.
   */
  protected async onDialogClosed(result: AdminFormDialogResult): Promise<void> {
    const open = this.dialogFor();
    const decided = this.decidedId;
    this.decidedId = null;
    this.dialogFor.set(null);
    this.resetForm();
    if (result.message) this.liveMessage.set(result.message);
    if (decided) {
      this.removeRow(decided);
      return;
    }
    if (result.reload) await this.load();
    if (!open) return;
    const id = open.row.id;
    // A stale accept comes back with Accept disabled, so focus goes to Decline.
    const opener =
      open.mode === 'accept' ? `contest-${id}-decline-open` : this.openerId(id, open.mode);
    this.refocus([opener, 'admin-contests-heading']);
  }

  /** Every dialog opens on a clean form. */
  private resetForm(): void {
    this.formError.set(null);
    this.formText.set('');
    this.internalNote.set('');
    this.noteMissing.set(false);
    this.sourceUrl.set('');
    this.sourceProblem.set(null);
    this.protestNote.set('');
    this.protestNoteMissing.set(false);
  }

  protected onSourceInput(event: Event): void {
    this.sourceUrl.set((event.target as HTMLInputElement).value);
    if (this.sourceProblem()) this.sourceProblem.set(null);
  }

  protected onInternalNoteInput(event: Event): void {
    this.internalNote.set((event.target as HTMLTextAreaElement).value);
  }

  protected onFormInput(event: Event): void {
    this.formText.set((event.target as HTMLTextAreaElement).value);
    if (this.noteMissing()) this.noteMissing.set(false);
  }

  /** `typed` is the danger form's trimmed reason on a decline; the accept form's
   *  note is read from `formText`. */
  protected async confirm(
    id: string,
    decision: ContestDecision,
    typed: string = this.formText(),
  ): Promise<void> {
    if (this.pendingActionId()) return;
    const note = typed.trim();
    // Read before the row is dropped: only an open AECi row is in the count.
    const row = this.contests().find((c) => c.id === id);
    if (decision === 'accept' && !note && row && this.acceptNoteRequired(row)) {
      this.showNoteMissing(id);
      return;
    }
    const sourceRequired = decision === 'accept' && !!row && this.acceptSourceRequired(row);
    const sourceUrl = sourceRequired ? this.sourceUrl().trim() : '';
    if (sourceRequired && (!sourceUrl || !isHttpsUrl(sourceUrl))) {
      this.showSourceProblem(id, sourceUrl ? 'invalid' : 'missing');
      return;
    }
    const internalNote = decision === 'accept' ? this.internalNote().trim() : '';
    const input: AdminDecideContestInput = {
      decision,
      ...(note ? { note } : {}),
      ...(internalNote ? { internalNote } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
    };
    const wasCounted = !!row && this.isActionable(row);
    // The danger form's contract: clear the error and go busy, both synchronously.
    this.formError.set(null);
    this.pendingActionId.set(id);
    try {
      await this.api.decide(id, input);
      if (wasCounted) this.summaryStore.decrement('contests');
      this.decidedId = id;
      this.pendingActionId.set(null);
      this.dialog().finish(
        decision === 'accept'
          ? $localize`:@@admin.contests.announce.accepted2:Contest accepted. A review issue is being filed in Linear.`
          : $localize`:@@admin.contests.announce.declined:Contest declined. The vendor that filed it can see your note.`,
      );
    } catch (err) {
      this.pendingActionId.set(null);
      this.handleDecisionError(id, decision, err);
    }
  }

  /**
   * `409 CONTEST_NOT_OPEN`: someone else closed it first. Say so and reload, so the
   * row shows the state that won. `409 CONTEST_ROUTED_TO_OWNER`: the owner decides
   * this row. Anything else is a retryable failure.
   */
  private handleDecisionError(id: string, decision: ContestDecision, err: unknown): void {
    const code = apiErrorCode(err);
    if (code === 'VALIDATION_FAILED' && apiErrorField(err) === 'note' && decision === 'accept') {
      // AECI-1191: the row was claimed after the list loaded, so the accept now
      // changes a vendor-held value. Keep the form open and ask for the note.
      this.noteForcedId.set(id);
      this.showNoteMissing(id);
      return;
    }
    if (
      code === 'VALIDATION_FAILED' &&
      apiErrorField(err) === 'sourceUrl' &&
      decision === 'accept'
    ) {
      // AECI-1628: the row was claimed after the list loaded, so the accept is now
      // recorded as AECi's correction. Keep the form open and ask for the source.
      this.sourceForcedId.set(id);
      this.showSourceProblem(id, this.sourceUrl().trim() ? 'invalid' : 'missing');
      return;
    }
    if (code === 'CONTEST_NOT_OPEN') {
      this.dialog().finish(
        $localize`:@@admin.contests.announce.alreadyDecided:Already decided. That contest was closed before your decision reached it, so the list has been reloaded.`,
        { reload: true },
      );
      return;
    }
    if (code === 'CONTEST_VALUE_STALE') {
      // The value moved since this list loaded. Reload so the row shows the live
      // value and the stale note, and say why nothing changed.
      this.dialog().finish(
        $localize`:@@admin.contests.announce.stale:Not accepted. The value on the integration changed after this contest was filed, so accepting would overwrite it. The list has been reloaded to show the current value.`,
        { reload: true },
      );
      return;
    }
    if (code === 'FIELD_LOCKED_BY_AECI') {
      // AECI-1237 (§11d.5): the field carries an AECi lock. Accepting would write
      // the column the lock holds, so the lock is lifted first, on the vendor page.
      this.fail(
        id,
        decision,
        $localize`:@@admin.contests.action.locked:This field carries an AEC Integrations lock. Lift it under Field corrections on the vendor page, then decide again. Nothing was changed.`,
      );
      return;
    }
    if (code === 'CONTEST_ROUTED_TO_OWNER') {
      this.fail(
        id,
        decision,
        $localize`:@@admin.contests.action.routedToOwner:The integration's owner decides this contest, not AEC Integrations. Nothing was changed.`,
      );
      return;
    }
    this.fail(
      id,
      decision,
      $localize`:@@admin.contests.action.failed:Something went wrong. Please try again.`,
    );
  }

  /**
   * Show a refusal in the open dialog. The danger form (Decline) focuses its own
   * alert. The accept form's alert takes focus here: the disabled confirm dropped it.
   * The dialog renders in the CDK overlay, so the id is looked up on the document.
   */
  private fail(id: string, decision: ContestDecision, message: string): void {
    this.formError.set(message);
    if (decision === 'accept') this.focusAfterRender(`contest-${id}-failed`);
  }

  /** Focus an element by id once the next render lands. */
  private focusAfterRender(elementId: string): void {
    afterNextRender(
      { write: () => this.document.getElementById(elementId)?.focus() },
      { injector: this.injector },
    );
  }

  private showNoteMissing(id: string): void {
    this.noteMissing.set(true);
    this.document.getElementById(`contest-note-${id}`)?.focus();
  }

  private showSourceProblem(id: string, problem: 'missing' | 'invalid'): void {
    this.sourceProblem.set(problem);
    this.document.getElementById(`contest-source-${id}`)?.focus();
  }

  // ── Protests (AECI-1009) ─────────────────────────────────────────────────

  protected readonly protestNote = signal('');
  protected readonly protestNoteMissing = signal(false);

  protected protestStatusLabel(status: ContestProtestStatus): string {
    return this.protestOptions.find((o) => o.key === status)?.label ?? status;
  }

  /** True while the owner can still reply: no reply yet and the due date ahead. */
  protected replyPending(c: AdminContest): boolean {
    const p = c.protest;
    return (
      !!p && p.status === 'open' && p.reply === null && Date.now() < Date.parse(p.reply_due_at)
    );
  }

  protected onProtestNote(event: Event): void {
    this.protestNote.set((event.target as HTMLTextAreaElement).value);
    if (this.protestNoteMissing()) this.protestNoteMissing.set(false);
  }

  protected async confirmProtest(id: string, decision: ContestProtestDecision): Promise<void> {
    if (this.pendingActionId()) return;
    const note = this.protestNote().trim();
    if (note === '') {
      this.protestNoteMissing.set(true);
      return;
    }
    this.formError.set(null);
    this.pendingActionId.set(id);
    try {
      await this.api.decideProtest(id, { decision, note });
      this.summaryStore.decrement('contests');
      this.decidedId = id;
      this.pendingActionId.set(null);
      this.dialog().finish(
        decision === 'uphold'
          ? $localize`:@@admin.contests.protest.announce.upheld:Recorded: AEC Integrations agrees with the submitter. Both vendors can see your note. The listing did not change.`
          : $localize`:@@admin.contests.protest.announce.rejected:Recorded: AEC Integrations agrees with the owner. Both vendors can see your note, and the submitter cannot contest this field again for 90 days unless its value changes.`,
      );
    } catch (err) {
      this.pendingActionId.set(null);
      if (apiErrorCode(err) === 'PROTEST_NOT_OPEN') {
        this.dialog().finish(
          $localize`:@@admin.contests.protest.announce.notOpen:Already decided or withdrawn. The list has been reloaded.`,
          { reload: true },
        );
      } else {
        this.formError.set(
          $localize`:@@admin.contests.protest.failed:Something went wrong. Please try again.`,
        );
        this.focusAfterRender(`contest-${id}-protest-failed`);
      }
    }
  }

  /** Drop a decided row, then move focus by the queues' one rule
   *  (`queueFocusAfterRemoval`): the row that took its place, the heading, or
   *  nowhere when the row was not on screen. */
  private removeRow(id: string): void {
    const index = this.contests().findIndex((c) => c.id === id);
    this.contests.update((list) => list.filter((c) => c.id !== id));
    this.total.update((n) => Math.max(0, n - 1));
    const target = queueFocusAfterRemoval(index, 1, 1, this.contests());
    if (target.kind === 'none') return;
    if (target.kind === 'heading') {
      this.focusAfterRender('admin-contests-heading');
      return;
    }
    const selector = `[aria-controls="contest-${target.row.id}-detail"]`;
    afterNextRender(
      { write: () => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus() },
      { injector: this.injector },
    );
  }
}

/** The `field` from the API's `{ error: { field } }` envelope, or `null`. */
function apiErrorField(err: unknown): string | null {
  if (!(err instanceof HttpErrorResponse)) return null;
  const inner = (err.error as { error?: { field?: unknown } } | null | undefined)?.error;
  return typeof inner?.field === 'string' ? inner.field : null;
}

/** The `code` from the API's `{ error: { code } }` envelope, or `null`. */
function apiErrorCode(err: unknown): string | null {
  if (!(err instanceof HttpErrorResponse)) return null;
  const inner = (err.error as { error?: { code?: unknown } } | null | undefined)?.error;
  return typeof inner?.code === 'string' ? inner.code : null;
}
