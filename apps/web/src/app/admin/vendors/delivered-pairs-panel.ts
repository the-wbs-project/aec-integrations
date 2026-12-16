import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
  type OnInit,
} from '@angular/core';

import type { AdminDeliveredPair, AdminDeliveredPairsResponse } from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';

import { AecButton } from '../../shared/button/button';
import { FIELD_INPUT_CLASS, FIELD_LABEL_CLASS } from '../../shared/form-field/form-field-classes';

import {
  AdminDialogBody,
  AdminFormDialog,
  injectRefocus,
  type AdminFormDialogResult,
} from '../console/admin-form-dialog';
import { AdminVendorsApi } from './admin-vendors-api';

type LoadState = 'loading' | 'loaded' | 'failed';

/** The select's value for "No owner". Never a UUID. `null` on the wire. */
const NO_OWNER = '__none__';

/**
 * The pairs one connector product delivers, on the Products tab of `/admin/vendors/:id`
 * (AECI-2045, `ADMIN_PANEL_SPEC.md` §5.7). Since AECI-2202 it renders inside the row's
 * "Integrations through this connector…" dialog, whose title and intro name the list. Both tables, live and retired, with the
 * owner and the claim state, from `GET /api/admin/products/:id/delivered-pairs`. It
 * needs no catalogue row, unlike `/admin/connectors`.
 *
 * Each row's **Change owner** opens a second `AdminFormDialog`, stacked on the host's
 * (AECI-2549), that sets `built_by_vendor_id` through
 * `PUT /api/admin/integrations/:id/owner`, with a required reason. The server reuses the
 * owner contest accept's writer, so a reassignment of a claimed pair clears its claim.
 * The response's pair replaces the row in place. The CDK sends Escape to the top dialog
 * only, so Escape or Cancel closes the owner dialog and focus returns to the row's
 * button. While the save runs, the owner dialog stops Escape and `busyChange` keeps the
 * host's dialog open too. A lost race closes the owner dialog and reloads the list.
 *
 * Host-owned chrome: once the owner dialog has closed, its sentence goes out through
 * {@link announce}, and the host dialog's region speaks it, as `ConnectorKindControl`'s does.
 */
@Component({
  selector: 'aec-delivered-pairs-panel',
  imports: [AdminDialogBody, AdminFormDialog, AecButton],
  template: `
    <!-- AECI-2202: the host dialog's title names the list, so the panel has no heading. -->
    <div class="space-y-3">
      @switch (state()) {
        @case ('loading') {
          <p class="text-sm text-(--text-secondary)" i18n="@@admin.deliveredPairs.loading">
            Loading the pairs…
          </p>
        }
        @case ('failed') {
          <div class="flex flex-wrap items-center gap-3">
            <p class="text-sm text-(--text-primary)" i18n="@@admin.deliveredPairs.failed">
              Could not load the pairs this product delivers.
            </p>
            <button
              type="button"
              aecButton
              variant="secondary"
              compact
              (click)="load()"
              i18n="@@admin.deliveredPairs.retry"
            >
              Try again
            </button>
          </div>
        }
        @case ('loaded') {
          @if (pairs().length === 0) {
            <p class="text-sm text-(--text-secondary)" i18n="@@admin.deliveredPairs.empty">
              No pairs are recorded as delivered through this product.
            </p>
          } @else {
            <ul class="m-0 list-none divide-y divide-(--border-default) p-0">
              @for (pair of pairs(); track pair.id) {
                <li class="space-y-1 py-3 text-sm" [attr.data-delivered-pair]="pair.id">
                  <p class="font-bold text-(--text-primary)">{{ title(pair) }}</p>
                  <p class="text-(--text-secondary)">{{ endpoints(pair) }}</p>
                  <p class="text-(--text-primary)" data-testid="delivered-pair-state">
                    {{ ownerLine(pair) }}
                    <span aria-hidden="true"> · </span>
                    {{ claimLabel(pair) }}
                    <span aria-hidden="true"> · </span>
                    {{ liveLabel(pair) }}
                  </p>
                  <!-- AECI-2549: opens the stacked owner dialog below. -->
                  <button
                    type="button"
                    [id]="fieldId(pair, 'change')"
                    [attr.aria-label]="changeLabel(pair)"
                    aecButton
                    variant="secondary"
                    compact
                    (click)="edit(pair)"
                    i18n="@@admin.deliveredPairs.change"
                  >
                    Change owner
                  </button>
                </li>
              }
            </ul>
          }
        }
      }
    </div>

    <!-- AECI-2549: the owner form, in a second dialog stacked on the Products tab's
         (DESIGN.md "The Detached-Form Rule"). One per panel, outside the list, so a
         reload cannot destroy it mid-write. The CDK sends Escape to the top dialog
         only, and this one stops it while the save runs. -->
    <aec-admin-form-dialog
      #ownerDlg
      i18n-dialogTitle="@@admin.deliveredPairs.dialog.title"
      dialogTitle="Change owner"
      [subtitle]="editingTitle()"
      [busy]="saving()"
      testId="delivered-pair-owner-dialog"
      (closed)="onDialogClosed($event)"
    >
      <ng-template aecAdminDialogBody>
        @if (editing(); as pair) {
          <form
            method="dialog"
            class="space-y-3"
            [attr.aria-label]="formLabel(pair)"
            (submit)="save($event, pair)"
            novalidate
          >
            <p class="text-xs text-(--text-secondary)" i18n="@@admin.deliveredPairs.form.help">
              A new owner on a claimed pair clears its claim, and promote can write the row again.
              On an unclaimed pair the next promote may write the owner back, unless the review app
              records the same owner.
            </p>
            <div class="space-y-1">
              <label
                [for]="fieldId(pair, 'owner')"
                [class]="labelClass"
                i18n="@@admin.deliveredPairs.form.owner"
                >Owner</label
              >
              <select
                [id]="fieldId(pair, 'owner')"
                [class]="inputClass"
                (change)="pickedOwner.set(selectValue($event))"
              >
                <option
                  [value]="noOwner"
                  [selected]="pickedOwner() === noOwner"
                  i18n="@@admin.deliveredPairs.form.noOwner"
                >
                  No owner
                </option>
                @for (choice of choicesFor(pair); track choice.id) {
                  <option [value]="choice.id" [selected]="pickedOwner() === choice.id">
                    {{ choice.name }}
                  </option>
                }
              </select>
            </div>
            <div class="space-y-1">
              <label
                [for]="fieldId(pair, 'reason')"
                [class]="labelClass"
                i18n="@@admin.deliveredPairs.form.reasonShown"
                >Reason (required, shown to the current owner of a claimed pair)</label
              >
              <textarea
                #reasonField
                [id]="fieldId(pair, 'reason')"
                rows="2"
                maxlength="1000"
                [class]="inputClass"
                [value]="reason()"
                [attr.aria-invalid]="formError() ? 'true' : null"
                (input)="reason.set(textValue($event))"
              ></textarea>
            </div>
            @if (formError(); as message) {
              <p role="alert" class="text-xs font-medium text-(--text-primary)">
                {{ message }}
              </p>
            }
            <div class="flex flex-wrap gap-2">
              <button aecButton compact type="submit" [disabled]="saving()">
                @if (saving()) {
                  <span i18n="@@admin.deliveredPairs.form.saving">Saving…</span>
                } @else {
                  <span i18n="@@admin.deliveredPairs.form.save">Save owner</span>
                }
              </button>
              <button
                type="button"
                aecButton
                variant="secondary"
                compact
                [disabled]="saving()"
                (click)="ownerDlg.close()"
                i18n="@@admin.deliveredPairs.form.cancel"
              >
                Cancel
              </button>
            </div>
          </form>
        }
      </ng-template>
    </aec-admin-form-dialog>
  `,
})
export class DeliveredPairsPanel implements OnInit {
  private readonly api = inject(AdminVendorsApi);
  private readonly refocus = injectRefocus();

  readonly productId = input.required<string>();
  readonly announce = output<string>();
  /** AECI-2202: a write is in flight. The host dialog will not close until it settles,
   *  so the write's result is never emitted from a destroyed component. */
  readonly busyChange = output<boolean>();

  private readonly reasonField = viewChild<ElementRef<HTMLTextAreaElement>>('reasonField');
  private readonly ownerDialog = viewChild.required(AdminFormDialog);

  protected readonly state = signal<LoadState>('loading');
  private readonly data = signal<AdminDeliveredPairsResponse | null>(null);
  protected readonly pairs = computed(() => this.data()?.pairs ?? []);
  /** The pair the owner dialog shows. A snapshot from the opener's click, kept until
   *  `(closed)`, so a reload cannot swap the form under the operator. */
  protected readonly editing = signal<AdminDeliveredPair | null>(null);
  /** The owner dialog's subtitle names the pair. */
  protected readonly editingTitle = computed(() => {
    const pair = this.editing();
    return pair ? this.title(pair) : null;
  });
  protected readonly pickedOwner = signal(NO_OWNER);
  protected readonly reason = signal('');
  protected readonly saving = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly noOwner = NO_OWNER;

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    this.state.set('loading');
    try {
      this.data.set(await this.api.getDeliveredPairs(this.productId()));
      this.state.set('loaded');
    } catch {
      this.state.set('failed');
    }
  }

  protected title(pair: AdminDeliveredPair): string {
    return (
      pair.name ??
      $localize`:@@admin.deliveredPairs.untitled:${pair.product_a.name}:A: and ${pair.product_b.name}:B:`
    );
  }

  protected endpoints(pair: AdminDeliveredPair): string {
    const a = pair.product_a.name;
    const b = pair.product_b.name;
    return $localize`:@@admin.deliveredPairs.endpoints:Connects ${a}:A: and ${b}:B:`;
  }

  protected ownerLine(pair: AdminDeliveredPair): string {
    const owner = pair.owner?.name;
    return owner
      ? $localize`:@@admin.deliveredPairs.owner:Owner: ${owner}:OWNER:`
      : $localize`:@@admin.deliveredPairs.noOwnerOnFile:No owner on file`;
  }

  protected claimLabel(pair: AdminDeliveredPair): string {
    return pair.claimed_at
      ? $localize`:@@admin.deliveredPairs.claimed:Claimed`
      : $localize`:@@admin.deliveredPairs.notClaimed:Not claimed`;
  }

  protected liveLabel(pair: AdminDeliveredPair): string {
    if (!pair.retired_at) return $localize`:@@admin.deliveredPairs.live:Live`;
    return pair.retired_by === 'aeci'
      ? $localize`:@@admin.deliveredPairs.retiredAeci:Retired by AEC Integrations`
      : $localize`:@@admin.deliveredPairs.retiredOwner:Retired by the owner`;
  }

  protected changeLabel(pair: AdminDeliveredPair): string {
    const name = this.title(pair);
    return $localize`:@@admin.deliveredPairs.change.aria:Change owner: ${name}:PAIR:`;
  }

  protected formLabel(pair: AdminDeliveredPair): string {
    const name = this.title(pair);
    return $localize`:@@admin.deliveredPairs.form.aria:Owner of ${name}:PAIR:`;
  }

  /** The connector's vendors, the pair's endpoint vendors and the owner on file, once
   *  each, A to Z. The write accepts any vendor; these are the ones that can offer it. */
  protected choicesFor(pair: AdminDeliveredPair): { id: string; name: string }[] {
    const all = [
      ...(this.data()?.connector_vendors ?? []),
      ...pair.endpoint_vendors,
      ...(pair.owner ? [pair.owner] : []),
    ];
    const byId = new Map(all.map((v) => [v.id, v]));
    return [...byId.values()].sort(
      (x, y) => compareText(x.name, y.name) || compareText(x.id, y.id),
    );
  }

  protected fieldId(pair: AdminDeliveredPair, field: string): string {
    return `delivered-pair-${pair.id}-${field}`;
  }

  protected selectValue(event: Event): string {
    return (event.target as HTMLSelectElement).value;
  }

  protected textValue(event: Event): string {
    return (event.target as HTMLTextAreaElement).value;
  }

  /** A row's Change owner: open the stacked dialog. Runs in the click (NG0602). */
  protected edit(pair: AdminDeliveredPair): void {
    this.editing.set(pair);
    this.pickedOwner.set(pair.owner?.id ?? NO_OWNER);
    this.reason.set('');
    this.formError.set(null);
    this.ownerDialog().open();
  }

  /** The owner dialog has closed and the host's dialog is visible again: its region
   *  says what the save did. A lost race reloads the list first. Focus returns to the
   *  row's button through the CDK; `refocus` covers a reload that re-rendered it. */
  protected async onDialogClosed(result: AdminFormDialogResult): Promise<void> {
    const pair = this.editing();
    this.editing.set(null);
    this.formError.set(null);
    if (result.message) this.announce.emit(result.message);
    if (result.reload) await this.load();
    if (pair) this.refocus([this.fieldId(pair, 'change')]);
  }

  protected async save(event: Event, pair: AdminDeliveredPair): Promise<void> {
    event.preventDefault();
    if (this.saving()) return;
    const reason = this.reason().trim();
    if (reason === '') {
      this.formError.set(
        $localize`:@@admin.deliveredPairs.error.reason:Add a reason. It is kept in the audit log.`,
      );
      this.reasonField()?.nativeElement.focus();
      return;
    }
    const picked = this.pickedOwner();
    this.setSaving(true);
    this.formError.set(null);
    try {
      const result = await this.api.setIntegrationOwner(pair.id, {
        owner_vendor_id: picked === NO_OWNER ? null : picked,
        reason,
      });
      this.setSaving(false);
      this.data.update((current) =>
        current
          ? {
              ...current,
              pairs: current.pairs.map((p) => (p.id === result.pair.id ? result.pair : p)),
            }
          : current,
      );
      const name = this.title(result.pair);
      const owner = result.pair.owner?.name;
      this.ownerDialog().finish(
        !result.changed
          ? $localize`:@@admin.deliveredPairs.announce.unchanged:${name}:PAIR: already had that owner. Nothing changed.`
          : owner
            ? $localize`:@@admin.deliveredPairs.announce.saved:Owner of ${name}:PAIR: saved: ${owner}:OWNER:.`
            : $localize`:@@admin.deliveredPairs.announce.cleared:${name}:PAIR: now has no owner on file.`,
      );
    } catch (err) {
      this.setSaving(false);
      if (errorCode(err) === 'INTEGRATION_CHANGED_WHILE_SAVING') {
        this.ownerDialog().finish(
          $localize`:@@admin.deliveredPairs.error.changed:The pair changed while you were saving. Nothing was written. The list is reloaded.`,
          { reload: true },
        );
      } else {
        this.formError.set(messageForError(err));
      }
    }
  }

  /** Both dialogs wait for the save: this one through `busy`, the host's through
   *  `busyChange`. Cleared before `finish()`, so the dialog may close. */
  private setSaving(value: boolean): void {
    this.saving.set(value);
    this.busyChange.emit(value);
  }

  /** The Label role (AECI-2083 admin recipe). */
  protected readonly labelClass = FIELD_LABEL_CLASS;
  /** The shared field recipe (`shared/form-field/form-field-classes.ts`). */
  protected readonly inputClass = FIELD_INPUT_CLASS;
}

function errorCode(err: unknown): string | null {
  if (!(err instanceof HttpErrorResponse)) return null;
  return (err.error as { error?: { code?: string } } | null)?.error?.code ?? null;
}

function messageForError(err: unknown): string {
  const code = errorCode(err);
  if (code === 'INTEGRATION_NOT_CONNECTOR_DELIVERED') {
    return $localize`:@@admin.deliveredPairs.error.notDelivered:This row is no longer delivered through a connector, so its owner is not set here. Reload the page.`;
  }
  if (err instanceof HttpErrorResponse) {
    if (err.status === 400 || err.status === 422) {
      return $localize`:@@admin.deliveredPairs.error.invalid:That owner or reason was not accepted. Check both and try again.`;
    }
    if (err.status === 404) {
      return $localize`:@@admin.deliveredPairs.error.gone:This pair or vendor no longer exists. Reload the page.`;
    }
    if (err.status === 403) {
      return $localize`:@@admin.deliveredPairs.error.forbidden:Your session no longer has admin access. Sign in again.`;
    }
  }
  return $localize`:@@admin.deliveredPairs.error.generic:We couldn't save the owner. Try again.`;
}
