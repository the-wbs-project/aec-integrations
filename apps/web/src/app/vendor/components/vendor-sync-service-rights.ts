import {
  Component,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  BrnDialog,
  BrnDialogClose,
  BrnDialogContent,
  BrnDialogDescription,
  BrnDialogTitle,
} from '@spartan-ng/brain/dialog';
import {
  REMOVAL_REASON_CODES,
  type SyncServiceRights,
  type PairFlowDirection,
  type RemovalReasonCode,
} from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import {
  CHOICE_CARD_CLASS,
  CHOICE_INPUT_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AecIcon } from '../../shared/icon/icon';
import { removalReasonLabel } from './removal-labels';
import { VendorApi } from '../vendor-api';
import { VendorPortalAnnouncer } from '../vendor-announcer';

type Panel = 'veto' | 'existence' | 'flow';

/**
 * What the rights block reads from its row (AECI-2110). A Connectors-section delivered
 * pair (`EvidencedPairContestTarget`) fits as it is; a connector-powered `integrations`
 * row is shaped to it on the integration page. Both write through the same routes,
 * which resolve the id in either table (§11e.1).
 */
export interface SyncRightsTarget {
  readonly id: string;
  readonly sync_service_rights?: SyncServiceRights | null;
  readonly connector: { readonly name: string };
  readonly owner: { readonly name: string } | null;
  readonly context_product: { readonly id: string; readonly name: string };
  readonly other_product: { readonly id: string; readonly name: string };
}

/**
 * An endpoint vendor's three rights on a pair a Sync Service delivers (AECI-2042,
 * rulings 8 to 10 on AECI-2035, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.6). Mounted by
 * the Connectors section under each delivered pair whose contest target carries
 * `sync_service_rights`, and in the integration page's Change requests section.
 *
 * Each of the three buttons opens its form in a dialog (AECI-2247, `DESIGN.md` "The
 * Detached-Form Rule"). The dialog follows the logo dialog model: a Spartan `BrnDialog`
 * that opens on its title, cannot be dismissed while it sends, closes on success, and
 * announces once it has closed (AECI-2126).
 *
 * - "Remove this integration from our product" says what happens before anything is
 *   sent: the pair leaves every public page at once, the public page shows nothing
 *   about it, the Sync Service is told at once with the reason, and the Sync Service
 *   cannot bring it back but can object to AEC Integrations on three grounds. Since
 *   AECI-2192 (ruling 66) the reason is a required choice from the fixed list
 *   (`REMOVAL_REASON_CODES`), not free text. This company can withdraw the removal
 *   later. The dialog's own button is the confirm step. No browser dialog.
 * - "Report that it is not offered" goes to AEC Integrations. The pair stays listed.
 * - "Report a wrong data flow" names one flow and, optionally, the right direction.
 *
 * Writes are pessimistic. Outcomes go through the portal's one live region, and the
 * CDK returns focus to the button that opened the dialog. Directions are the pair's own
 * A/B frame, named with the two product names, so nothing is framed against the
 * reader's product twice.
 */
@Component({
  selector: 'aec-vendor-sync-service-rights',
  imports: [
    AecButton,
    AecIcon,
    BrnDialog,
    BrnDialogClose,
    BrnDialogContent,
    BrnDialogDescription,
    BrnDialogTitle,
  ],
  host: { class: 'block' },
  template: `
    @let rights = target().sync_service_rights;
    @if (rights) {
      <div class="space-y-3 px-5 pb-4" data-sync-service-rights>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            aecButton
            variant="secondary"
            compact
            aria-haspopup="dialog"
            (click)="open('veto')"
            i18n="@@vendor.syncRights.veto.trigger"
          >
            Remove this integration from our product
          </button>
          <button
            type="button"
            aecButton
            variant="secondary"
            compact
            aria-haspopup="dialog"
            [disabled]="rights.open_reports.includes('existence')"
            (click)="open('existence')"
            i18n="@@vendor.syncRights.existence.trigger"
          >
            Report that it is not offered
          </button>
          @if (rights.flows.length > 0) {
            <button
              type="button"
              aecButton
              variant="secondary"
              compact
              aria-haspopup="dialog"
              (click)="open('flow')"
              i18n="@@vendor.syncRights.flow.trigger"
            >
              Report a wrong data flow
            </button>
          }
        </div>
        @if (rights.open_reports.includes('existence')) {
          <p class="text-sm text-(--text-secondary)" i18n="@@vendor.syncRights.existence.open">
            Your report that this is not offered is with AEC Integrations.
          </p>
        }

        <brn-dialog
          [role]="'alertdialog'"
          [autoFocus]="'first-heading'"
          [disableClose]="busy()"
          (closed)="onClosed()"
        >
          <ng-template brnDialogContent>
            <div class="aec-dialog max-h-[85vh] w-[min(92vw,34rem)] overflow-y-auto p-6 md:p-8">
              <div class="flex items-start justify-between gap-4">
                <h2
                  brnDialogTitle
                  tabindex="-1"
                  class="rounded-mark focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
                >
                  @switch (panel()) {
                    @case ('veto') {
                      <span i18n="@@vendor.syncRights.veto.title"
                        >Remove this integration from our product</span
                      >
                    }
                    @case ('existence') {
                      <span i18n="@@vendor.syncRights.existence.title"
                        >Report that it is not offered</span
                      >
                    }
                    @case ('flow') {
                      <span i18n="@@vendor.syncRights.flow.title">Report a wrong data flow</span>
                    }
                  }
                </h2>
                <button
                  aecButton
                  variant="ghost"
                  iconOnly
                  brnDialogClose
                  type="button"
                  [disabled]="busy()"
                  class="-me-3 -mt-2 shrink-0"
                  i18n-aria-label="@@vendor.syncRights.close"
                  aria-label="Close"
                >
                  <aec-icon name="x" decorative />
                </button>
              </div>
              <div
                brnDialogDescription
                class="mt-2 space-y-2 text-sm leading-relaxed text-(--text-secondary)"
              >
                <p class="font-medium text-(--text-primary)" i18n="@@vendor.syncRights.dialog.pair">
                  {{ target().context_product.name }} and {{ target().other_product.name }}, through
                  {{ target().connector.name }}
                </p>
                @switch (panel()) {
                  @case ('veto') {
                    <p class="max-w-prose" i18n="@@vendor.syncRights.veto.explain.v3">
                      This takes the integration off the public site at once: the pair page, both
                      product pages and the {{ target().connector.name }} page. The public page
                      shows nothing about the removal. {{ ownerName() }} is told at once, with the
                      reason you pick and the time. {{ ownerName() }} cannot bring it back or add it
                      again.
                    </p>
                    <p class="max-w-prose" i18n="@@vendor.syncRights.veto.objection.v2">
                      {{ ownerName() }} can object to AEC Integrations on three grounds only: the
                      removal came from an account that should not have had access, it named the
                      wrong product, or its reason is plainly false on its face. We answer an
                      objection within five business days of receiving it. If we agree, the
                      integration returns and we tell you why. You can withdraw the removal later
                      from Change requests.
                    </p>
                  }
                  @case ('existence') {
                    <p class="max-w-prose" i18n="@@vendor.syncRights.existence.explain">
                      AEC Integrations checks it. The integration stays listed while we check. If we
                      confirm it, we take it off the site.
                    </p>
                  }
                  @case ('flow') {
                    <p class="max-w-prose">
                      @if (rights.flows_decided_by_owner) {
                        <span i18n="@@vendor.syncRights.flow.owner"
                          >{{ ownerName() }} keeps the data flows on this integration and
                          decides.</span
                        >
                      } @else {
                        <span i18n="@@vendor.syncRights.flow.aeci"
                          >AEC Integrations keeps the data flows on this integration and
                          decides.</span
                        >
                      }
                    </p>
                  }
                }
              </div>

              <form method="dialog" novalidate class="mt-6 space-y-4" (submit)="onSubmit($event)">
                @switch (panel()) {
                  @case ('veto') {
                    <fieldset
                      class="m-0 space-y-2 border-0 p-0"
                      [attr.aria-describedby]="error() ? errorId() : null"
                    >
                      <legend [class]="labelClass" i18n="@@vendor.syncRights.veto.reasonLegend">
                        Your reason (required)
                      </legend>
                      @for (code of reasonCodes; track code) {
                        <label [class]="choiceCardClass">
                          <input
                            type="radio"
                            [class]="choiceInputClass"
                            [attr.name]="'veto-reason-' + target().id"
                            [value]="code"
                            [checked]="reasonCode() === code"
                            [attr.aria-invalid]="error() && !reasonCode() ? 'true' : null"
                            (change)="reasonCode.set(code)"
                          />
                          {{ reasonLabel(code) }}
                        </label>
                      }
                    </fieldset>
                  }
                  @case ('existence') {
                    <div class="space-y-1">
                      <label
                        [class]="labelClass"
                        for="exist-reason-{{ target().id }}"
                        i18n="@@vendor.syncRights.existence.reasonLabel"
                        >What you know (required)</label
                      >
                      <textarea
                        id="exist-reason-{{ target().id }}"
                        [class]="inputClass"
                        rows="3"
                        maxlength="1000"
                        required
                        [value]="reason()"
                        [attr.aria-invalid]="error() && !reason().trim() ? 'true' : null"
                        (input)="reason.set(valueOf($event))"
                      ></textarea>
                    </div>
                  }
                  @case ('flow') {
                    <div class="space-y-1">
                      <label
                        [class]="labelClass"
                        for="flow-claim-{{ target().id }}"
                        i18n="@@vendor.syncRights.flow.claimLabel"
                        >Data flow</label
                      >
                      <select
                        id="flow-claim-{{ target().id }}"
                        [class]="inputClass"
                        class="w-auto"
                        (change)="claimId.set(valueOf($event))"
                      >
                        @for (f of rights.flows; track f.claim_id) {
                          <option
                            [value]="f.claim_id"
                            [selected]="claimId() === f.claim_id"
                            [disabled]="rights.open_flow_claim_ids.includes(f.claim_id)"
                          >
                            {{ f.data_object_name }}: {{ directionLabel(f.direction) }}
                          </option>
                        }
                      </select>
                    </div>
                    <div class="space-y-1">
                      <label
                        [class]="labelClass"
                        for="flow-dir-{{ target().id }}"
                        i18n="@@vendor.syncRights.flow.proposedLabel"
                        >What is right</label
                      >
                      <select
                        id="flow-dir-{{ target().id }}"
                        [class]="inputClass"
                        class="w-auto"
                        (change)="proposed.set(valueOf($event))"
                      >
                        <option value="" i18n="@@vendor.syncRights.flow.none">
                          It should not be listed
                        </option>
                        <option value="a_to_b">{{ directionLabel('a_to_b') }}</option>
                        <option value="b_to_a">{{ directionLabel('b_to_a') }}</option>
                        <option value="both">{{ directionLabel('both') }}</option>
                      </select>
                    </div>
                    <div class="space-y-1">
                      <label
                        [class]="labelClass"
                        for="flow-reason-{{ target().id }}"
                        i18n="@@vendor.syncRights.flow.reasonLabel"
                        >Why (required)</label
                      >
                      <textarea
                        id="flow-reason-{{ target().id }}"
                        [class]="inputClass"
                        rows="3"
                        maxlength="1000"
                        required
                        [value]="reason()"
                        [attr.aria-invalid]="error() && !reason().trim() ? 'true' : null"
                        (input)="reason.set(valueOf($event))"
                      ></textarea>
                    </div>
                  }
                }

                @if (error(); as message) {
                  <p role="alert" [id]="errorId()" [class]="errorClass">{{ message }}</p>
                }

                <div class="flex flex-wrap justify-end gap-3 pt-2">
                  <button
                    type="button"
                    aecButton
                    variant="secondary"
                    brnDialogClose
                    [disabled]="busy()"
                    i18n="@@vendor.syncRights.cancel"
                  >
                    Cancel
                  </button>
                  @if (panel() === 'veto') {
                    <button
                      type="submit"
                      aecButton
                      [disabled]="busy()"
                      i18n="@@vendor.syncRights.veto.confirm"
                    >
                      Remove it from our product
                    </button>
                  } @else {
                    <button
                      type="submit"
                      aecButton
                      [disabled]="busy()"
                      i18n="@@vendor.syncRights.send"
                    >
                      Send
                    </button>
                  }
                </div>
              </form>
            </div>
          </ng-template>
        </brn-dialog>
      </div>
    }
  `,
})
export class VendorSyncServiceRights {
  readonly target = input.required<SyncRightsTarget>();
  /** Emitted after a write, once the dialog has closed and announced, so the section
   *  reloads. A reload that ran first would destroy this block and its dialog. */
  readonly changed = output<void>();

  private readonly api = inject(VendorApi);
  private readonly announcer = inject(VendorPortalAnnouncer);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild(BrnDialog);

  protected readonly panel = signal<Panel>('veto');
  protected readonly reason = signal('');
  /** The removal's fixed reason (AECI-2192, ruling 66). No free text. */
  protected readonly reasonCode = signal<RemovalReasonCode | null>(null);
  protected readonly reasonCodes = REMOVAL_REASON_CODES;
  protected readonly reasonLabel = removalReasonLabel;
  protected readonly choiceCardClass = CHOICE_CARD_CLASS;
  protected readonly choiceInputClass = CHOICE_INPUT_CLASS;
  protected readonly claimId = signal<string | null>(null);
  protected readonly proposed = signal<string>('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** The success sentence, announced once the dialog has closed (AECI-2126). */
  private pendingAnnouncement = '';

  protected readonly ownerName = computed(
    () =>
      this.target().owner?.name ?? $localize`:@@vendor.syncRights.ownerFallback:The Sync Service`,
  );
  protected readonly errorId = computed(() => `sync-rights-error-${this.target().id}`);

  /** The Label role (AECI-2083 portal recipe). */
  protected readonly labelClass = FIELD_LABEL_CLASS;
  /** The shared field recipe (`shared/form-field/form-field-classes.ts`). */
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;

  /** A form control's value, from its event. */
  protected valueOf(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
  }

  /** A stored direction named with the two products, A first. */
  protected directionLabel(direction: PairFlowDirection): string {
    const t = this.target();
    const contextIsA = t.context_product.id < t.other_product.id;
    const a = contextIsA ? t.context_product.name : t.other_product.name;
    const b = contextIsA ? t.other_product.name : t.context_product.name;
    if (direction === 'both') return $localize`:@@vendor.syncRights.dir.both:both ways`;
    return direction === 'a_to_b'
      ? $localize`:@@vendor.syncRights.dir.oneWay:${a}:from: to ${b}:to:`
      : $localize`:@@vendor.syncRights.dir.oneWay:${b}:from: to ${a}:to:`;
  }

  /** Opens one form in the dialog with a clean draft. Called from a click only (NG0602). */
  protected open(panel: Panel): void {
    this.reset();
    const rights = this.target().sync_service_rights;
    const first = rights?.flows.find((f) => !rights.open_flow_claim_ids.includes(f.claim_id));
    this.claimId.set(first?.claim_id ?? null);
    this.panel.set(panel);
    this.dialog()?.open();
  }

  protected onSubmit(event: Event): void {
    event.preventDefault();
    if (this.busy()) return;
    const panel = this.panel();
    if (panel === 'veto') void this.submitVeto();
    else if (panel === 'existence') void this.submitExistence();
    else void this.submitFlow();
  }

  /** Escape, the backdrop, Cancel, the close button, or a send that landed. */
  protected onClosed(): void {
    const pending = this.pendingAnnouncement;
    this.reset();
    if (!pending) return;
    this.announcer.announce(pending);
    this.changed.emit();
  }

  private reset(): void {
    this.pendingAnnouncement = '';
    this.busy.set(false);
    this.error.set(null);
    this.reason.set('');
    this.reasonCode.set(null);
    this.proposed.set('');
  }

  private async submitVeto(): Promise<void> {
    const code = this.reasonCode();
    if (!code) {
      return this.error.set(
        $localize`:@@vendor.syncRights.veto.reasonCodeRequired:Choose a reason first.`,
      );
    }
    await this.run(
      () => this.api.fileVeto(this.target().id, code),
      $localize`:@@vendor.syncRights.veto.done:Removed from your product. It is off the public site now.`,
    );
  }

  private async submitExistence(): Promise<void> {
    const reason = this.reason().trim();
    if (!reason) return this.error.set(this.reasonRequired());
    await this.run(
      () => this.api.submitPairContest(this.target().id, { kind: 'existence', reason }),
      $localize`:@@vendor.syncRights.existence.done:Sent to AEC Integrations. The integration stays listed while we check.`,
    );
  }

  private async submitFlow(): Promise<void> {
    const reason = this.reason().trim();
    const claimId = this.claimId();
    if (!reason) return this.error.set(this.reasonRequired());
    if (!claimId) return;
    const proposed = this.proposed();
    await this.run(
      () =>
        this.api.submitPairContest(this.target().id, {
          kind: 'data_flow',
          claim_id: claimId,
          reason,
          ...(proposed ? { proposed_direction: proposed as PairFlowDirection } : {}),
        }),
      $localize`:@@vendor.syncRights.flow.done:Data flow report sent.`,
    );
  }

  private reasonRequired(): string {
    return $localize`:@@vendor.syncRights.reasonRequired:Add a reason first.`;
  }

  /** Sends, then closes and announces. A refusal keeps the draft and says why. */
  private async run(write: () => Promise<unknown>, sentence: string): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await write();
    } catch (e) {
      this.busy.set(false);
      const code = (e as { error?: { error?: { code?: string } } }).error?.error?.code;
      this.error.set(
        code === 'VETO_DUPLICATE'
          ? $localize`:@@vendor.syncRights.err.vetoDuplicate:Your company already removed this integration.`
          : code === 'PAIR_CONTEST_DUPLICATE'
            ? $localize`:@@vendor.syncRights.err.duplicate:You already have this report open.`
            : code === 'CONTEST_NO_CHANGE'
              ? $localize`:@@vendor.syncRights.err.noChange:That is the direction on record now.`
              : code === 'RATE_LIMITED'
                ? $localize`:@@vendor.syncRights.err.rateLimited:Too many requests. Try again in a minute.`
                : $localize`:@@vendor.syncRights.err.generic:That did not go through. Try again.`,
      );
      return;
    }
    this.busy.set(false);
    this.pendingAnnouncement = sentence;
    // `disableClose` reaches the open dialog through an effect, so close after the
    // render that lifts it (the logo dialog's rule).
    afterNextRender(() => this.dialog()?.close(), { injector: this.injector });
  }
}
