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
  AdminIntegrationMoveRequest,
  DecideMoveRequest,
  IntegrationMoveRequestReason,
  IntegrationMoveRequestStatus,
  MoveRequestStaleReason,
} from '@aeci/shared';
import {
  ADMIN_REASON_MAX,
  INTEGRATION_EDIT_MAX_LENGTH,
  suggestMovedIntegrationName,
} from '@aeci/shared';

import { Chip } from '../../shared/chip/chip';
import { FIELD_HINT_CLASS, FIELD_INPUT_CLASS } from '../../shared/form-field/form-field-classes';
import { AdminSummaryStore } from '../admin-summary.store';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';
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
import { QUEUE_BODY_CLASS, QUEUE_DETAIL_GRID_CLASS } from '../reviews/queue-classes';
import { AdminRequestsApi } from './admin-requests-api';
import {
  RequestDecision,
  type RequestDecisionChoice,
  type RequestDecisionOption,
} from './request-decision';
import { RequestDecisionPanel } from './request-decision-panel';
import { RequestStatusTabs, type RequestTab, type SectionTab } from './request-status-tabs';
import { AecButton } from '../../shared/button/button';

/** One request covers the backlog. The API caps `perPage` at 100. */
const PAGE_SIZE = 100;

/** The two decisions on an open row. */
type Decision = 'move' | 'decline';

/** Each tab's API status. Accepted is Moved here. */
const TAB_STATUS: Record<SectionTab, IntegrationMoveRequestStatus> = {
  open: 'open',
  accepted: 'moved',
  declined: 'declined',
};

/**
 * Integration move requests (AECI-2452, `docs/ADMIN_PANEL_SPEC.md` §5.17c and
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8–§4.9.9): the fourth section of
 * `/admin/requests`. A vendor asked AECi to move an integration it cannot move itself.
 *
 * The page's one decision pattern (`RequestDecision`, §5.17a), in the section's one
 * dialog (AECI-2483). **Move it** runs the AECi move the request names and sets the
 * request moved, in one write. It is an AECi override, so it takes a required reason
 * the owner reads (§11d.2). **Decline** takes a required reason the asking vendor
 * reads. Both take an optional internal note, projected into the panel, that no vendor
 * sees. The dialog closes on success, then the row shows its outcome.
 *
 * A stale request (the row moved or is gone since it was filed) disables **Move it**
 * and says why. The API answers the same with `409 INTEGRATION_MOVE_REQUEST_STALE`,
 * and the row then shows the notice while the dialog stays open with the refusal. A
 * request another admin decided first closes the dialog and reloads the list without
 * touching the badge, as the other sections do.
 *
 * AECI-2481 (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.15): the **Move it** dialog also
 * offers the integration name, prefilled with the old product renamed to the new one
 * (`suggestMovedIntegrationName`), else the current name. It is sent only when it
 * differs. A name AECi locked shows read-only, and the move keeps it.
 */
@Component({
  selector: 'aec-move-request-queue',
  imports: [
    AdminDialogBody,
    AdminDisclosureButton,
    AdminFormDialog,
    AecButton,
    Chip,
    DatePipe,
    RequestDecision,
    RequestDecisionPanel,
    RequestStatusTabs,
    RouterLink,
  ],
  host: { class: 'mt-14 block' },
  templateUrl: './move-request-queue.html',
})
export class MoveRequestQueue {
  private readonly api = inject(AdminRequestsApi);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly refocus = injectRefocus();
  private readonly dialog = viewChild.required(AdminFormDialog);

  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly detailGridClass = QUEUE_DETAIL_GRID_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly nameMax = INTEGRATION_EDIT_MAX_LENGTH.name;
  /** Disclosure, integration, asked by, change, submitted, status. */
  protected readonly columnCount = 6;
  protected readonly reasonMaxLength = ADMIN_REASON_MAX;
  protected readonly reasonHint = $localize`:@@admin.moveRequests.reason.hint:The vendor that asked sees this reason.`;

  private readonly openIds = signal<ReadonlySet<string>>(new Set());

  protected readonly rows = signal<readonly AdminIntegrationMoveRequest[]>([]);
  protected readonly total = signal(0);
  protected readonly truncated = computed(() => this.total() > this.rows().length);
  private loadSeq = 0;
  protected readonly tab = signal<SectionTab>('open');
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly liveMessage = signal('');

  /** The row the dialog shows. Kept until `(closed)`, so the dialog's content does not
   *  vanish while it closes. */
  protected readonly dialogId = signal<string | null>(null);
  /** Which decision the dialog is: the name field shows on "Move it" only. */
  protected readonly dialogKey = signal<string | null>(null);
  protected readonly pendingId = signal<string | null>(null);
  /** The dialog's refusal. */
  protected readonly formError = signal<string | null>(null);
  /** The internal note in the dialog. Projected, so the section owns it. */
  protected readonly internalNote = signal('');
  /** The integration name typed into the "Move it" dialog (AECI-2481). */
  protected readonly nameDraft = signal('');
  /** The decided row, applied once the dialog has closed. */
  private decidedOnClose: AdminIntegrationMoveRequest | null = null;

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
      const res = await this.api.listMoveRequests({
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
    if (tab === 'in_review') return;
    if (this.tab() === tab) return;
    this.tab.set(tab);
    this.formError.set(null);
    void this.load();
  }

  /** A row's decision: open the dialog. Runs in the opener's click, never an effect. */
  protected openDecision(id: string, key: string): void {
    this.dialogId.set(id);
    this.dialogKey.set(key);
    this.internalNote.set('');
    const row = this.rows().find((r) => r.id === id);
    this.nameDraft.set(row ? this.nameStart(row).value : '');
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
    this.internalNote.set('');
    this.nameDraft.set('');
    this.formError.set(null);
    if (decided) {
      this.rows.update((list) => list.map((r) => (r.id === decided.id ? decided : r)));
    }
    if (result.message) this.liveMessage.set(result.message);
    if (result.reload) await this.load();
    if (!id) return;
    this.refocus([
      `move-request-${id}-outcome`,
      `move-request-${id}-${key}`,
      'admin-move-requests-heading',
    ]);
  }

  protected onName(event: Event): void {
    this.nameDraft.set((event.target as HTMLInputElement).value);
  }

  /**
   * Where the "Move it" name starts (AECI-2481): the old product renamed to the new
   * one, else the current name. A locked name starts, and stays, as it is.
   */
  protected nameStart(row: AdminIntegrationMoveRequest): {
    value: string;
    suggested: boolean;
  } {
    const current = row.integration_name;
    if (row.name_locked || !row.from_product || !row.to_product) {
      return { value: current ?? '', suggested: false };
    }
    const suggestion = suggestMovedIntegrationName(
      current,
      row.from_product.name,
      row.to_product.name,
    );
    return { value: suggestion ?? current ?? '', suggested: suggestion !== null };
  }

  protected nameHint(row: AdminIntegrationMoveRequest): string {
    if (this.nameStart(row).suggested) {
      const from = this.productName(row.from_product);
      const to = this.productName(row.to_product);
      return $localize`:@@admin.moveRequests.name.hintSuggested:The name mentioned ${from}:FROM:, so it now names ${to}:TO:. Edit it if you need to.`;
    }
    return $localize`:@@admin.moveRequests.name.hint:Shown on the integration's public page. Edit it if it names the old product.`;
  }

  protected onNote(event: Event): void {
    this.internalNote.set((event.target as HTMLTextAreaElement).value);
  }

  protected async decide(
    row: AdminIntegrationMoveRequest,
    choice: RequestDecisionChoice,
  ): Promise<void> {
    if (this.pendingId()) return;
    const kind = choice.key as Decision;
    const note = this.internalNote().trim();
    // AECI-2481: the name, sent on "Move it" only when it differs from the current one.
    const name = kind === 'move' && !row.name_locked ? this.nameDraft().trim() : null;
    if (name === '' && row.integration_name !== null) {
      this.fail(
        row.id,
        $localize`:@@admin.moveRequests.name.required:Enter a name. An integration's name cannot be left empty.`,
      );
      return;
    }
    const rename = name && name !== row.integration_name ? name : null;
    const body: DecideMoveRequest =
      kind === 'move'
        ? {
            action: 'move',
            reason: choice.reason,
            ...(note ? { internalNote: note } : {}),
            ...(rename ? { name: rename } : {}),
          }
        : { action: 'decline', reason: choice.reason, ...(note ? { internalNote: note } : {}) };

    this.formError.set(null);
    this.pendingId.set(row.id);
    try {
      const decided = await this.api.decideMoveRequest(row.id, body);
      this.summaryStore.decrement('requests');
      this.decidedOnClose = decided;
      this.pendingId.set(null);
      this.dialog().finish(this.doneMessage(kind, this.integrationName(row)));
    } catch (err) {
      this.pendingId.set(null);
      const refusal = refusalOf(err);
      if (refusal.kind === 'decided') {
        this.dialog().finish(
          $localize`:@@admin.moveRequests.announce.alreadyDecided:Already decided. The list has been reloaded.`,
          { reload: true },
        );
      } else if (refusal.kind === 'stale') {
        // The row changed under the request: show the notice, and Move it is disabled.
        const stale = refusal.reason;
        this.rows.update((list) =>
          list.map((r) => (r.id === row.id ? { ...r, stale_reason: stale } : r)),
        );
        this.fail(row.id, this.staleLine(stale));
      } else {
        if (refusal.code === 'FIELD_LOCKED_BY_AECI') {
          // A lock landed since the list loaded: show the name read-only from now on.
          this.rows.update((list) =>
            list.map((r) => (r.id === row.id ? { ...r, name_locked: true } : r)),
          );
          this.nameDraft.set(row.integration_name ?? '');
        }
        this.fail(row.id, this.refusalMessage(refusal.code));
      }
    }
  }

  /** The integration's name, or its two products when it has none. */
  protected integrationName(row: AdminIntegrationMoveRequest): string {
    if (row.integration_name) return row.integration_name;
    const from = row.from_product?.name;
    const other = row.unchanged_product?.name;
    if (from && other) {
      return $localize`:@@admin.moveRequests.pairName:${other}:OTHER: and ${from}:FROM:`;
    }
    return $localize`:@@admin.moveRequests.integrationGone:An integration no longer on record`;
  }

  protected productName(product: { name: string } | null): string {
    return product?.name ?? $localize`:@@admin.productRequests.gone:No longer on record`;
  }

  /** Why the vendor could not move it, from the status check at submit. */
  protected reasonCodeLine(code: IntegrationMoveRequestReason): string {
    switch (code) {
      case 'not_owner':
        return $localize`:@@admin.moveRequests.code.notOwner:They do not maintain this integration, or no owner is on file.`;
      case 'company_change':
        return $localize`:@@admin.moveRequests.code.companyChange:The move changes the company on the integration, and that company has data on it.`;
      case 'connector_delivered':
        return $localize`:@@admin.moveRequests.code.connector:A connector that is not a Sync Service delivers it.`;
    }
  }

  protected staleLine(reason: MoveRequestStaleReason): string {
    return reason === 'row_gone'
      ? $localize`:@@admin.moveRequests.stale.gone:The integration is no longer on record, so it cannot be moved. Decline the request.`
      : $localize`:@@admin.moveRequests.stale.changed:The integration no longer has the products this request was filed against, so it cannot be moved as asked. Decline the request.`;
  }

  protected outcomeLine(row: AdminIntegrationMoveRequest): string {
    const reason = row.decision_reason ?? '';
    switch (row.status) {
      case 'moved':
        return $localize`:@@admin.moveRequests.outcome.moved:Moved. Reason: ${reason}:REASON:`;
      case 'declined':
        return $localize`:@@admin.moveRequests.outcome.declined:Declined. Reason: ${reason}:REASON:`;
      case 'withdrawn':
        return $localize`:@@admin.moveRequests.outcome.withdrawn:The vendor withdrew this request.`;
      case 'closed':
        return $localize`:@@admin.moveRequests.outcome.closed:Closed when the integration was retired.`;
      default:
        return '';
    }
  }

  private doneMessage(kind: Decision, name: string): string {
    return kind === 'move'
      ? $localize`:@@admin.moveRequests.announce.moved:${name}:NAME: moved. The vendors have been told.`
      : $localize`:@@admin.moveRequests.announce.declined:Request for ${name}:NAME: declined. The vendor has been told.`;
  }

  private refusalMessage(code: string | null): string {
    switch (code) {
      case 'INTEGRATION_MOVE_PROMOTE_WRITABLE':
        return $localize`:@@admin.moveRequests.error.promoteWritable:Promote still writes this integration, so a move here would be undone. Fix its products in the review app, then decline this request.`;
      case 'INTEGRATION_RETIRED':
        return $localize`:@@admin.moveRequests.error.retired:This integration is retired. Restore it before you move it, or decline the request.`;
      case 'INTEGRATION_VETOED':
        return $localize`:@@admin.moveRequests.error.vetoed:A vendor removed this integration or one on the new pair, so it cannot move while the removal stands. Decline the request.`;
      case 'INTEGRATION_MOVE_DUPLICATE':
        return $localize`:@@admin.moveRequests.error.duplicate:An integration between the new pair of products is already on record. Decline the request.`;
      case 'INTEGRATION_CONNECTOR_POWERED':
        return $localize`:@@admin.moveRequests.error.connector:A connector that is not a Sync Service delivers this integration, so nobody can move it yet. Decline the request.`;
      case 'INTEGRATION_MOVE_FRAME_CONFLICT':
        return $localize`:@@admin.moveRequests.error.frame:A data flow on this integration is listed both ways and as two-way at once. Tidy its data flows first.`;
      case 'FIELD_LOCKED_BY_AECI':
        return $localize`:@@admin.moveRequests.error.nameLocked:AEC Integrations locked this integration's name with a field correction. The name now stays as it is. Confirm again to move it, or lift the lock first to rename it.`;
      case 'INTEGRATION_INVALID_VALUE':
        return $localize`:@@admin.moveRequests.error.nameInvalid:This name cannot be saved. Enter a name that is not empty and not too long.`;
      case 'INTEGRATION_CHANGED_WHILE_SAVING':
        return $localize`:@@admin.moveRequests.error.changed:The request or its integration changed while you were deciding. Reload and try again.`;
      default:
        return $localize`:@@admin.requests.action.failed:Something went wrong. Please try again.`;
    }
  }

  protected statusTone(status: IntegrationMoveRequestStatus) {
    let key: AdminStatusKey;
    switch (status) {
      case 'open':
        key = 'open';
        break;
      case 'moved':
        key = 'done';
        break;
      case 'declined':
        key = 'declined';
        break;
      case 'withdrawn':
        key = 'withdrawn';
        break;
      case 'closed':
        key = 'ended';
        break;
    }
    return adminStatusTone(key);
  }

  protected statusLabel(status: IntegrationMoveRequestStatus): string {
    switch (status) {
      case 'open':
        return $localize`:@@admin.requests.filter.status.open:Open`;
      case 'moved':
        return $localize`:@@admin.moveRequests.status.moved:Moved`;
      case 'declined':
        return $localize`:@@admin.licenseReleases.filter.declined:Declined`;
      case 'withdrawn':
        return $localize`:@@admin.moveRequests.status.withdrawn:Withdrawn`;
      case 'closed':
        return $localize`:@@admin.moveRequests.status.closed:Closed`;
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

  protected rowLabel(row: AdminIntegrationMoveRequest): string {
    const name = this.integrationName(row);
    const vendor = row.vendor?.name ?? $localize`:@@admin.productRequests.gone:No longer on record`;
    return $localize`:@@admin.moveRequests.row.label:Move request for ${name}:NAME: from ${vendor}:VENDOR:`;
  }

  private buildOptions(row: AdminIntegrationMoveRequest): readonly RequestDecisionOption[] {
    const name = this.integrationName(row);
    const from = this.productName(row.from_product);
    const to = this.productName(row.to_product);
    return [
      {
        key: 'move',
        kind: 'accept',
        label: $localize`:@@admin.moveRequests.action.move:Move it`,
        formLabel: $localize`:@@admin.moveRequests.form.move:Move ${name}:NAME:`,
        summary: $localize`:@@admin.moveRequests.move.summary:${name}:NAME: moves from ${from}:FROM: to ${to}:TO:. Its owner, data flows and owner answers stay. Other companies' confirmations are cleared unless both products are in one platform family. On a change of company, the old product's links are deleted, and the company that leaves loses its requests and private conversations on it. Every vendor of the products is told.`,
        confirmLabel: $localize`:@@admin.moveRequests.confirm.move:Move the integration`,
        busyLabel: $localize`:@@admin.moveRequests.moving:Moving…`,
        disabled: row.stale_reason !== null,
        note: {
          label: $localize`:@@admin.moveRequests.move.reasonLabel:Reason shown to the vendors`,
          hint: $localize`:@@admin.moveRequests.move.reasonHint:The owner reads this reason. The vendor that asked is told the integration moved.`,
          required: true,
        },
      },
      {
        key: 'decline',
        kind: 'decline',
        label: $localize`:@@admin.licenseReleases.action.decline:Decline`,
        formLabel: $localize`:@@admin.moveRequests.form.decline:Decline the move of ${name}:NAME:`,
        summary: $localize`:@@admin.moveRequests.decline.summary:The integration stays where it is, and the vendor that asked is told the reason.`,
        confirmLabel: $localize`:@@admin.licenseReleases.confirm.decline:Decline request`,
        busyLabel: $localize`:@@admin.licenseReleases.declining:Declining…`,
      },
    ];
  }

  /** Show a refusal in the open dialog and move focus to it: the disabled confirm
   *  dropped it (AECI-1994). The dialog renders in the CDK overlay, outside this
   *  component, so the id is looked up on the document. */
  private fail(id: string, message: string): void {
    this.formError.set(message);
    afterNextRender(
      { write: () => this.document.getElementById(`move-request-${id}-error`)?.focus() },
      { injector: this.injector },
    );
  }
}

type Refusal =
  | { kind: 'decided' }
  | { kind: 'stale'; reason: MoveRequestStaleReason }
  | { kind: 'failed'; code: string | null };

/** Map a failed decision to what the panel does next. */
function refusalOf(err: unknown): Refusal {
  if (!(err instanceof HttpErrorResponse)) return { kind: 'failed', code: null };
  const error = (err.error as { error?: { code?: unknown; details?: unknown } } | null)?.error;
  const code = typeof error?.code === 'string' ? error.code : null;
  if (err.status === 404) return { kind: 'decided' };
  if (err.status === 409 && code === 'INTEGRATION_MOVE_REQUEST_NOT_OPEN') {
    return { kind: 'decided' };
  }
  if (err.status === 409 && code === 'INTEGRATION_MOVE_REQUEST_STALE') {
    const raw = (error?.details as { stale_reason?: unknown } | undefined)?.stale_reason;
    return { kind: 'stale', reason: raw === 'row_gone' ? 'row_gone' : 'endpoint_changed' };
  }
  return { kind: 'failed', code };
}
