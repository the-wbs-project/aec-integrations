import { HttpErrorResponse } from '@angular/common/http';
import { Component, computed, inject, input, output, signal } from '@angular/core';

import {
  ADMIN_REASON_MAX,
  INTEGRATION_EDIT_MAX_LENGTH,
  suggestMovedIntegrationName,
  type AdminMoveIntegrationResponse,
  type AdminVendorIntegrationRow,
  type IntegrationMoveCheckResponse,
  type IntegrationMoveOutcomeItem,
} from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { FIELD_HINT_CLASS, FIELD_INPUT_CLASS } from '../../shared/form-field/form-field-classes';
import {
  ProductCombobox,
  type ProductComboboxItem,
  type ProductComboboxSearch,
} from '../../shared/product-combobox/product-combobox';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';
import { CONSOLE_LABEL_CLASS } from '../console/console-table';
import { AdminDangerAction, type AdminDangerConfirmStep } from '../console/danger-action';
import { AdminRequestsApi } from '../requests/admin-requests-api';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import { AdminVendorsApi } from './admin-vendors-api';

type Side = 'source' | 'target';

/**
 * The AECi move started from an integration's admin row, with no request (AECI-2452,
 * `ADMIN_PANEL_SPEC.md` §5.17c, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9).
 *
 * The body of the Move dialog (AECI-2482). `VendorIntegrationsPanel` owns the
 * `BrnDialog`, its title and its description, and opens it from the row's Move
 * button (`DESIGN.md` "The Detached-Form Rule"). This component is what sits inside.
 *
 * Two parts. The setup picks the side to change and the new product, and runs the
 * status check (`GET /api/admin/integrations/:id/move-check`). A check that stops the
 * move says why and offers nothing. A check that allows it opens the console's
 * shared danger form in its `embedded` mode (`<aec-admin-danger-action>`, §5.0d): the
 * outcome as read-only facts, a required reason the owner reads, an optional internal
 * note, and a two-step confirm. The setup's controls sit outside the danger form,
 * because a control inside its facts would submit it on Enter.
 *
 * One Cancel at a time: the setup's until the danger form opens, then the danger
 * form's. Both emit `closed`, and the host closes the dialog. While the move sends,
 * `busyChange` is true and the host refuses every close.
 *
 * Changing the side or the product drops the last check, so the form never confirms a
 * move the operator did not check. The write answers the lane it ran in. A refusal at
 * commit (the row changed since the check) shows in the danger form.
 */
@Component({
  selector: 'aec-admin-integration-move',
  imports: [AdminDangerAction, AecButton, ProductCombobox],
  template: `
    <div class="grid gap-4" data-testid="admin-integration-move">
      <fieldset class="grid gap-2">
        <legend [class]="labelClass" i18n="@@admin.integrationMove.side.legend">
          The product to change
        </legend>
        @for (option of sides(); track option.side) {
          <label class="flex items-center gap-2 text-t-14 text-(--text-primary)">
            <input
              type="radio"
              [name]="idBase() + '-side'"
              [value]="option.side"
              [checked]="side() === option.side"
              (change)="pickSide(option.side)"
              [attr.data-move-side]="option.side"
            />
            {{ option.name }}
          </label>
        }
      </fieldset>

      <div class="grid max-w-sm gap-2">
        @if (chosen(); as product) {
          <p [class]="labelClass" i18n="@@admin.integrationMove.product.label">The new product</p>
          <div
            class="flex items-center gap-3 rounded-control border border-(--border-default) bg-(--surface-base) px-3 py-2"
            data-testid="admin-integration-move-chosen"
          >
            <span class="min-w-0 flex-1 truncate text-t-14 font-semibold text-(--text-primary)">{{
              product.name
            }}</span>
            <button
              aecButton
              variant="secondary"
              compact
              type="button"
              (click)="pickProduct(null)"
              i18n="@@admin.integrationMove.product.change"
            >
              Change
            </button>
          </div>
        } @else {
          <label
            [for]="idBase() + '-product'"
            [class]="labelClass"
            i18n="@@admin.integrationMove.product.label"
            >The new product</label
          >
          <aec-product-combobox
            [inputId]="idBase() + '-product'"
            [search]="search"
            [describedBy]="idBase() + '-product-hint'"
            (picked)="pickProduct($event)"
            (announce)="announce.emit($event)"
          />
          <p
            [id]="idBase() + '-product-hint'"
            [class]="hintClass"
            i18n="@@admin.integrationMove.product.hint"
          >
            Only promoted products are listed.
          </p>
        }
      </div>

      <div class="flex flex-wrap items-center gap-3">
        <button
          aecButton
          variant="secondary"
          compact
          type="button"
          [disabled]="!side() || !chosen() || checking()"
          (click)="runCheck()"
          data-testid="admin-integration-move-check"
        >
          @if (checking()) {
            <span i18n="@@admin.integrationMove.checking">Checking…</span>
          } @else {
            <span i18n="@@admin.integrationMove.check">Check this move</span>
          }
        </button>
        @if (!formOpen()) {
          <button
            aecButton
            variant="ghost"
            type="button"
            (click)="closed.emit()"
            i18n="@@admin.vendors.integrations.cancel"
          >
            Cancel
          </button>
        }
      </div>

      @if (checkFailed()) {
        <p role="alert" [class]="failedClass" i18n="@@admin.integrationMove.checkFailed">
          We couldn't check this move. Try again.
        </p>
      }

      @if (check(); as result) {
        @if (stopLine(); as stop) {
          <p [class]="noticeClass" role="status" data-testid="admin-integration-move-stop">
            {{ stop }}
          </p>
        } @else {
          <aec-admin-danger-action
            embedded
            [openerLabel]="openerLabel"
            [confirmLabel]="confirmLabel"
            [busyLabel]="busyLabel"
            [warning]="warning()"
            [reasonLabel]="reasonLabel"
            [reasonHelp]="reasonHelp"
            [reasonRequired]="reasonRequired"
            [maxLength]="reasonMax"
            [noteLabel]="noteLabel"
            [noteHelp]="noteHelp"
            [noteMaxLength]="reasonMax"
            [confirmStep]="confirmStep"
            [error]="error()"
            [busy]="busy()"
            [(open)]="formOpen"
            [(note)]="internalNote"
            (confirmed)="confirm($event)"
            (cancelled)="onCancelled()"
            (lockedChange)="stepTwo.set($event)"
            [fieldsProblem]="nameProblem()"
          >
            <div
              dangerFacts
              class="grid gap-3 text-t-14"
              data-testid="admin-integration-move-facts"
            >
              @for (list of outcomeLists(); track list.key) {
                <div>
                  <p class="font-semibold text-(--text-primary)">{{ list.title }}</p>
                  <ul class="mt-1 list-disc ps-5 text-(--text-secondary)">
                    @for (line of list.lines; track $index) {
                      <li>{{ line }}</li>
                    }
                  </ul>
                </div>
              }
            </div>
            <!-- AECI-2481: the name, in the danger form's own field slot, before the
                 reason. Read-only on step two, like the reason. A locked name is text.
                 The copy is the request queue's "Move it" (same-behavior rule). -->
            <div dangerFields class="grid gap-2">
              @if (nameLocked()) {
                <div data-testid="admin-integration-move-name-locked">
                  <p [class]="labelClass" i18n="@@admin.moveRequests.name.label">
                    Integration name
                  </p>
                  <p class="mt-1 text-t-14 font-semibold text-(--text-primary)">
                    {{ currentName() }}
                  </p>
                  <p [class]="hintClass" class="mt-1" i18n="@@admin.moveRequests.name.locked">
                    AEC Integrations locked this name with a field correction, so the move keeps it.
                    Lift the lock on the integration to rename it.
                  </p>
                </div>
              } @else {
                <label
                  [for]="idBase() + '-name'"
                  [class]="labelClass"
                  i18n="@@admin.moveRequests.name.label"
                  >Integration name</label
                >
                <input
                  [id]="idBase() + '-name'"
                  type="text"
                  autocomplete="off"
                  [attr.maxlength]="nameMax"
                  [value]="nameDraft()"
                  [readOnly]="stepTwo()"
                  (input)="onName($event)"
                  [attr.aria-describedby]="idBase() + '-name-hint'"
                  [class]="inputClass"
                  class="read-only:bg-(--surface-sunken)"
                  data-testid="admin-integration-move-name"
                />
                <p
                  [id]="idBase() + '-name-hint'"
                  [class]="hintClass"
                  data-testid="admin-integration-move-name-hint"
                >
                  {{ nameHint() }}
                </p>
              }
            </div>
          </aec-admin-danger-action>
        }
      }
    </div>
  `,
})
export class AdminIntegrationMove {
  readonly row = input.required<AdminVendorIntegrationRow>();
  readonly moved = output<AdminMoveIntegrationResponse>();
  readonly closed = output<void>();
  readonly announce = output<string>();
  /** The move is sending. The host's dialog refuses every close while it is true. */
  readonly busyChange = output<boolean>();

  private readonly api = inject(AdminVendorsApi);
  private readonly requestsApi = inject(AdminRequestsApi);

  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly nameMax = INTEGRATION_EDIT_MAX_LENGTH.name;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  protected readonly reasonMax = ADMIN_REASON_MAX;

  protected readonly idBase = computed(() => `admin-integration-move-${this.row().id}`);
  protected readonly side = signal<Side | null>(null);
  protected readonly chosen = signal<ProductComboboxItem | null>(null);
  protected readonly check = signal<IntegrationMoveCheckResponse | null>(null);
  protected readonly checking = signal(false);
  protected readonly checkFailed = signal(false);
  protected readonly formOpen = signal(false);
  protected readonly internalNote = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** AECI-2481: the integration name as typed. Starts from {@link nameStart}. */
  protected readonly nameDraft = signal('');
  /** The danger form is on step two, so the name is read-only like the reason. */
  protected readonly stepTwo = signal(false);
  /** A commit answered `FIELD_LOCKED_BY_AECI`: the name is locked from now on. */
  private readonly lockedAtCommit = signal(false);
  /** Bumped per check, so a slow answer for an earlier choice never lands last. */
  private checkSeq = 0;

  protected readonly search: ProductComboboxSearch = (query) =>
    this.requestsApi.searchProducts(query);

  protected readonly sides = computed(() => {
    const row = this.row();
    return [
      { side: 'source' as const, name: row.source.name },
      { side: 'target' as const, name: row.target.name },
    ];
  });

  protected readonly openerLabel = $localize`:@@admin.integrationMove.opener:Move integration`;
  protected readonly confirmLabel = $localize`:@@admin.integrationMove.confirm:Move integration now`;
  protected readonly busyLabel = $localize`:@@admin.integrationMove.busy:Moving…`;
  protected readonly reasonLabel = $localize`:@@admin.vendors.integrations.reason.vendorLabel:Reason shown to the vendor (required)`;
  protected readonly reasonHelp = $localize`:@@admin.integrationMove.reasonHelp:The owner reads this in its portal messages. The other vendors of the products are told without it. It is recorded in the audit trail with your name.`;
  protected readonly reasonRequired = $localize`:@@admin.vendors.integrations.reason.vendorRequired:Enter a reason for the vendor. The owner reads it in its portal messages.`;
  protected readonly noteLabel = $localize`:@@admin.vendors.integrations.note.label:Internal note (optional, never shown to the vendor)`;
  protected readonly noteHelp = $localize`:@@admin.integrationMove.noteHelp:Only AECi sees this. It is kept in the audit log.`;
  protected readonly confirmStep: AdminDangerConfirmStep = {
    continueLabel: $localize`:@@admin.integrationMove.continue:Continue to the move`,
    title: $localize`:@@admin.integrationMove.stepTitle:Move this integration now?`,
    body: $localize`:@@admin.integrationMove.stepBody:The integration moves to the new product at once. What it clears cannot be restored by moving it back.`,
    editLabel: $localize`:@@admin.integrationMove.edit:Edit the reason`,
  };

  protected readonly warning = computed(() => {
    const row = this.row();
    const side = this.side();
    const to = this.chosen()?.name ?? '';
    const from = side === 'source' ? row.source.name : row.target.name;
    return $localize`:@@admin.integrationMove.warning:The integration moves from ${from}:FROM: to ${to}:TO:. Its old page sends readers to the new one. Every vendor of the products is told.`;
  });

  /** Why the check stops the move, or `null` when it may go ahead. */
  protected readonly stopLine = computed(() => {
    const check = this.check();
    if (!check) return null;
    if (check.status.promote_writable) {
      return $localize`:@@admin.integrationMove.stop.promote:Promote still writes this integration, so a move here would be undone by the next promote. Fix its products in the review app and promote it.`;
    }
    switch (check.reason) {
      case 'retired':
        return $localize`:@@admin.integrationMove.stop.retired:This integration is retired. Restore it before you move it.`;
      case 'vetoed':
        return $localize`:@@admin.integrationMove.stop.vetoed:A vendor of one of these products removed this integration, so it cannot move while the removal stands.`;
      case 'destination_vetoed':
        return $localize`:@@admin.integrationMove.stop.destinationVetoed:A vendor removed an integration between the new pair of products, so this integration cannot move onto it.`;
      case 'duplicate':
        return $localize`:@@admin.integrationMove.stop.duplicate:An integration between the new pair of products is already on record, so this move would make a duplicate.`;
      case 'connector_delivered':
        return $localize`:@@admin.integrationMove.stop.connector:A connector that is not a Sync Service delivers this integration, so nobody can move it in this build.`;
      default:
        return check.lane === 1 || check.lane === 2
          ? null
          : $localize`:@@admin.integrationMove.stop.other:This move cannot be made. Check the products and try again.`;
    }
  });

  protected readonly outcomeLists = computed(() => {
    const check = this.check();
    const outcome = check?.outcome;
    if (!check || !outcome) return [];
    const text = (items: readonly IntegrationMoveOutcomeItem[]) =>
      items.filter((i) => i.item !== 'pair_address').map((i) => outcomeItemText(i));
    return [
      {
        key: 'kept',
        title: $localize`:@@admin.integrationMove.facts.kept:Stays with the integration`,
        lines: text(outcome.kept),
      },
      {
        key: 'cleared',
        title: $localize`:@@admin.integrationMove.facts.cleared:Cleared`,
        lines: text(outcome.cleared),
      },
      {
        key: 'rekeyed',
        title: $localize`:@@admin.integrationMove.facts.rekeyed:Moves to the new product`,
        lines: text(outcome.rekeyed),
      },
    ].filter((list) => list.lines.length > 0);
  });

  /** The row's current name, as the last check read it. */
  protected readonly currentName = computed(() => this.check()?.status.name ?? null);
  /** AECi locked the name with a field correction (§11d.5): the move keeps it. */
  protected readonly nameLocked = computed(
    () => this.lockedAtCommit() || (this.check()?.status.name_locked ?? false),
  );

  /**
   * Where the name starts (AECI-2481): the old product renamed to the new one, else
   * the current name. A locked name starts, and stays, as it is. The request queue's
   * rule (`move-request-queue.ts`).
   */
  protected readonly nameStart = computed(() => {
    const current = this.currentName();
    const from = this.fromProductName();
    const to = this.chosen()?.name ?? null;
    if (this.nameLocked() || !from || !to) return { value: current ?? '', suggested: false };
    const suggestion = suggestMovedIntegrationName(current, from, to);
    return { value: suggestion ?? current ?? '', suggested: suggestion !== null };
  });

  protected readonly nameHint = computed(() => {
    if (this.nameStart().suggested) {
      const from = this.fromProductName() ?? '';
      const to = this.chosen()?.name ?? '';
      return $localize`:@@admin.moveRequests.name.hintSuggested:The name mentioned ${from}:FROM:, so it now names ${to}:TO:. Edit it if you need to.`;
    }
    return $localize`:@@admin.moveRequests.name.hint:Shown on the integration's public page. Edit it if it names the old product.`;
  });

  /**
   * An emptied name, caught on "Continue" by the danger form (`fieldsProblem`), so the
   * operator fixes it while the field is still editable. A row with no name may stay
   * without one. The queue's message.
   */
  protected readonly nameProblem = computed(() =>
    !this.nameLocked() && this.currentName() !== null && this.nameDraft().trim() === ''
      ? $localize`:@@admin.moveRequests.name.required:Enter a name. An integration's name cannot be left empty.`
      : null,
  );

  protected onName(event: Event): void {
    this.nameDraft.set((event.target as HTMLInputElement).value);
  }

  private fromProductName(): string | null {
    const row = this.row();
    const side = this.side();
    return side === 'source' ? row.source.name : side === 'target' ? row.target.name : null;
  }

  protected pickSide(side: Side): void {
    this.side.set(side);
    this.resetCheck();
  }

  protected pickProduct(product: ProductComboboxItem | null): void {
    this.chosen.set(product);
    this.resetCheck();
  }

  private resetCheck(): void {
    this.checkSeq++;
    this.check.set(null);
    this.checkFailed.set(false);
    this.formOpen.set(false);
    this.error.set(null);
    this.lockedAtCommit.set(false);
    this.stepTwo.set(false);
    this.nameDraft.set('');
  }

  private fromProductId(): string | null {
    const row = this.row();
    const side = this.side();
    return side === 'source' ? row.source.id : side === 'target' ? row.target.id : null;
  }

  protected async runCheck(): Promise<void> {
    const from = this.fromProductId();
    const to = this.chosen()?.id;
    if (!from || !to) return;
    const seq = ++this.checkSeq;
    this.checking.set(true);
    this.checkFailed.set(false);
    try {
      const result = await this.api.checkIntegrationMove(this.row().id, from, to);
      if (seq !== this.checkSeq) return;
      this.check.set(result);
      this.nameDraft.set(this.nameStart().value);
      if (!this.stopLine()) this.formOpen.set(true);
    } catch {
      if (seq === this.checkSeq) this.checkFailed.set(true);
    } finally {
      if (seq === this.checkSeq) this.checking.set(false);
    }
  }

  protected async confirm(reason: string): Promise<void> {
    const from = this.fromProductId();
    const to = this.chosen()?.id;
    if (!from || !to) return;
    // AECI-2481: the name, sent only when it differs from the current one. An emptied
    // name never gets here: the danger form stops it on "Continue" (`nameProblem`).
    const current = this.currentName();
    const name = this.nameLocked() ? null : this.nameDraft().trim();
    if (this.nameProblem()) return;
    const rename = name && name !== current ? name : null;
    this.error.set(null);
    this.setBusy(true);
    const note = this.internalNote().trim();
    try {
      const res = await this.api.moveIntegration(this.row().id, {
        from_product_id: from,
        to_product_id: to,
        reason,
        ...(note ? { internalNote: note } : {}),
        ...(rename ? { name: rename } : {}),
      });
      this.setBusy(false);
      this.formOpen.set(false);
      this.moved.emit(res);
    } catch (err) {
      this.setBusy(false);
      if (errorCode(err) === 'FIELD_LOCKED_BY_AECI') {
        // A lock landed since the check: show the name read-only from now on.
        this.lockedAtCommit.set(true);
        this.nameDraft.set(current ?? '');
      }
      this.error.set(moveErrorMessage(err));
    }
  }

  private setBusy(busy: boolean): void {
    this.busy.set(busy);
    this.busyChange.emit(busy);
  }

  /** The danger form's Cancel or Escape. It never fires while the move sends. */
  protected onCancelled(): void {
    this.error.set(null);
    this.closed.emit();
  }
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** One outcome item, as AECi reads it. */
function outcomeItemText(item: IntegrationMoveOutcomeItem): string {
  const n = item.count ?? 0;
  switch (item.item) {
    case 'record':
      return $localize`:@@admin.integrationMove.item.record:The record, its owner and its details`;
    case 'data_flows':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.flowsOne:1 data flow`,
        $localize`:@@admin.integrationMove.item.flowsMany:${n}:count: data flows`,
      );
    case 'owner_confirmations':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.ownerOne:The owner's answer on 1 data flow`,
        $localize`:@@admin.integrationMove.item.ownerMany:The owner's answers on ${n}:count: data flows`,
      );
    case 'other_confirmations':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.otherOne:1 confirmation by another company`,
        $localize`:@@admin.integrationMove.item.otherMany:${n}:count: confirmations by other companies`,
      );
    case 'open_contests':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.contestsOne:1 open change request`,
        $localize`:@@admin.integrationMove.item.contestsMany:${n}:count: open change requests`,
      );
    case 'open_reports':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.reportsOne:1 open data flow report`,
        $localize`:@@admin.integrationMove.item.reportsMany:${n}:count: open data flow reports`,
      );
    case 'open_threads':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.threadsOne:1 open private conversation`,
        $localize`:@@admin.integrationMove.item.threadsMany:${n}:count: open private conversations`,
      );
    case 'unchanged_side_links':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.linksKeptOne:1 link on the side that stays`,
        $localize`:@@admin.integrationMove.item.linksKeptMany:${n}:count: links on the side that stays`,
      );
    case 'changed_side_links':
      return plural(
        n,
        $localize`:@@admin.integrationMove.item.linksOne:1 link on the side that changes`,
        $localize`:@@admin.integrationMove.item.linksMany:${n}:count: links on the side that changes`,
      );
    case 'hides_and_locks':
      return $localize`:@@admin.integrationMove.item.hides:Anything AECi hid or locked on it`;
    case 'pair_address':
      return $localize`:@@admin.integrationMove.item.address:Its page address`;
  }
}

/** One message per refusal the move can answer at commit. */
function errorCode(err: unknown): unknown {
  return err instanceof HttpErrorResponse
    ? (err.error as { error?: { code?: unknown } } | null)?.error?.code
    : null;
}

function moveErrorMessage(err: unknown): string {
  switch (errorCode(err)) {
    case 'INTEGRATION_MOVE_PROMOTE_WRITABLE':
      return $localize`:@@admin.integrationMove.error.promote:Promote still writes this integration. Fix its products in the review app and promote it.`;
    case 'INTEGRATION_RETIRED':
    case 'INTEGRATION_VETOED':
    case 'INTEGRATION_MOVE_DUPLICATE':
    case 'INTEGRATION_CONNECTOR_POWERED':
    case 'INTEGRATION_CHANGED_WHILE_SAVING':
      return $localize`:@@admin.integrationMove.error.changed:The integration changed since you checked. Cancel, check the move again, and confirm.`;
    case 'INTEGRATION_MOVE_FRAME_CONFLICT':
      return $localize`:@@admin.integrationMove.error.frame:A data flow on this integration is listed both ways and as two-way at once. Tidy its data flows first.`;
    case 'FIELD_LOCKED_BY_AECI':
      return $localize`:@@admin.moveRequests.error.nameLocked:AEC Integrations locked this integration's name with a field correction. The name now stays as it is. Confirm again to move it, or lift the lock first to rename it.`;
    case 'INTEGRATION_INVALID_VALUE':
      return $localize`:@@admin.moveRequests.error.nameInvalid:This name cannot be saved. Enter a name that is not empty and not too long.`;
    case 'VALIDATION_FAILED':
      return $localize`:@@admin.vendors.integrations.error.validation:Enter a reason of up to 1,000 characters.`;
    case 'RATE_LIMITED':
      return $localize`:@@admin.vendors.integrations.error.rate:Too many requests in a short time. Wait a minute and try again.`;
    default:
      return $localize`:@@admin.integrationMove.error.generic:Could not move the integration. Try again.`;
  }
}
