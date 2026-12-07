import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import type {
  ProvisionVendorSeatResponse,
  VendorOwnedIntegrations,
  VendorProductRoles,
} from '@aeci/shared';

import { ownedIntegrationsLabel } from '../product-roles/owned-integrations-label';
import { productRolesLabel } from '../product-roles/product-roles-label';
import { SeatProvisionApi } from './seat-provision-api';
import { AecButton } from '../../shared/button/button';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import {
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { CONSOLE_CAPTION_CLASS } from '../console/console-table';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import {
  VENDOR_ACTIONS_CLASS,
  VENDOR_FIELD_CLASS,
  VENDOR_FORM_CLASS,
} from './vendor-console-classes';
import { CONSOLE_NOTICE_CLASS } from '../console/console-detail';

/** `ProvisionVendorSeatSchema.reason`'s cap, mirrored so the textarea can stop an
 *  over-long note before the round trip. A 400 from this endpoint covers BOTH the
 *  email shape and this length, and the client cannot tell them apart — so the
 *  copy names both and the field prevents the one it can. */
const REASON_MAX_LENGTH = 500;

/**
 * The seat-provisioning control (AECI-740's UI over its own endpoint).
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * `STAGE_2_SPEC.md` §8.9(1) settled that a pure **connector** vendor is never
 * sold verification, and gets a catalogue-maintenance seat instead. §8.9(2)
 * showed the seat cannot carry a plan — `vendors.verified` mirrors any live plan
 * (an entitlement row then, a license since AECI-1355), so ANY plan lights the
 * badge. Every prior path to a seat opened one on the way, which is why
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §5.2 had to tell operators not to press Grant
 * and to park the claim instead. This control is how a parked claim finally
 * resolves.
 *
 * ── IT RE-IMPLEMENTS NOTHING ────────────────────────────────────────────────
 * `POST /api/admin/vendors/:id/seats` owns the identity resolution, the 409
 * exclusivity refusals, the `audit_log` row in the same `db.batch`, and the
 * idempotent no-op. This control collects an address and renders what came back.
 *
 * ── WHY IT CONFIRMS, AND WHAT THE COPY MUST SAY ─────────────────────────────
 * A seat is portal access to a vendor's own record, so it is a consequence an
 * operator should have to mean — hence a two-step form rather than a one-click
 * button, matching the revoke directly beneath it. The copy states what the seat
 * is NOT (no entitlement, no attestation rights) for the same reason
 * `ManagedByControl` states that a handover grants no seat: nothing else on the
 * page corrects the assumption, and here the assumption runs the other way.
 *
 * ── IT WARNS; IT DOES NOT GATE ──────────────────────────────────────────────
 * On a vendor that owns endpoint products the control shows a warning and stays
 * ENABLED. That is the AECI-738 rule verbatim (§5.2 step 1): `product_role` is
 * curated upstream in the review app, so a mis-roled record would hard-block a
 * legitimate operator, and §5.2 is an operator procedure rather than an API rule.
 * Turning the procedure into a gate is a separate decision.
 *
 * It also notes a vendor that OWNS integrations (AECI-1041). Since ruling 14
 * (AECI-1663, 2026-11-09) an owner manages them on every plan, so the note says
 * a seat can claim, edit and retire them on Free and that no payment is needed
 * (AECI-2250). Same rule: a note, never a disabled button.
 *
 * ── HOST-OWNED CHROME ───────────────────────────────────────────────────────
 * No heading and no live region, matching `ManagedByControl`'s extraction
 * contract: `VendorDetail` owns the page's single
 * `role="status"` region and the heading level its outline requires, and
 * announcements leave through {@link announce}.
 *
 * ── FOCUS (AECI-1994) ───────────────────────────────────────────────────────
 * Opening the form focuses the email field, and Cancel or Escape returns focus to "Add
 * a seat". Escape does nothing while the request runs (AECI-2124).
 * A refusal focuses its message, because the confirm button was disabled while the
 * request ran and a disabled button drops focus. A provision closes back to "Add a
 * seat" and focuses it. `VendorDetail` refetches the vendor without blanking the page,
 * so the button keeps focus (AECI-2001).
 */
@Component({
  selector: 'aec-provision-seat-control',
  imports: [AecButton, AecFormSubmit],
  templateUrl: './provision-seat-control.html',
})
export class ProvisionSeatControl {
  private readonly api = inject(SeatProvisionApi);
  private readonly injector = inject(Injector);
  private readonly openButton = viewChild<ElementRef<HTMLButtonElement>>('openButton');
  private readonly emailInput = viewChild<ElementRef<HTMLInputElement>>('emailInput');
  private readonly failedAlert = viewChild<ElementRef<HTMLElement>>('failedAlert');

  readonly vendorId = input.required<string>();
  /** The §8.8(1) payer test, from the detail payload (AECI-738). Drives the
   *  warning ONLY — never the disabled state. */
  readonly isPureConnectorVendor = input.required<boolean>();
  readonly productRoles = input.required<VendorProductRoles>();
  /** The §5.2 step 1a owner test (AECI-1041). Drives the owner warning ONLY. */
  readonly ownedIntegrations = input.required<VendorOwnedIntegrations>();
  /** Prefix for the form controls' `id`/`for` pairs, so two controls could share
   *  a page without colliding. */
  readonly idPrefix = input.required<string>();
  readonly labelledBy = input<string | null>(null);

  /** The committed readout. The host refreshes the roster and the audit trail on
   *  it, because a provision writes a row to both. */
  readonly provisioned = output<ProvisionVendorSeatResponse>();
  /** Text for the host's polite live region. */
  readonly announce = output<string>();

  protected readonly formOpen = signal(false);
  protected readonly email = signal('');
  protected readonly reason = signal('');
  protected readonly pending = signal(false);
  protected readonly failedMessage = signal('');

  /** The aggregate role breakdown in words, through the SHARED label helper so
   *  this screen and `/admin/claims` cannot describe one vendor differently. */
  protected readonly rolesLabel = computed(() => productRolesLabel(this.productRoles()));

  /** A vendor owning NO products is UNKNOWN, not exempt (AECI-738) — so it gets
   *  the warning too. `is_pure_connector_vendor` is already `false` in that case;
   *  this is only about which sentence to show. */
  protected readonly noProducts = computed(() => this.productRoles().total === 0);

  /** A vendor that owns live integrations gets the owner note, whatever its
   *  product roles. Managing them is free (ruling 14, AECI-1663). */
  protected readonly ownsIntegrations = computed(() => this.ownedIntegrations().total > 0);
  protected readonly ownedLabel = computed(() => ownedIntegrationsLabel(this.ownedIntegrations()));

  protected readonly reasonMaxLength = REASON_MAX_LENGTH;

  protected readonly bodyClass = 'text-t-14 text-(--text-primary)';
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly noticeClass = CONSOLE_NOTICE_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  protected readonly formClass = VENDOR_FORM_CLASS;
  protected readonly fieldClass = VENDOR_FIELD_CLASS;
  protected readonly actionsClass = VENDOR_ACTIONS_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;

  protected readonly canSubmit = computed(
    () => this.email().trim().length > 0 && this.reason().length <= REASON_MAX_LENGTH,
  );

  protected openForm(): void {
    this.failedMessage.set('');
    this.formOpen.set(true);
    this.email.set('');
    this.reason.set('');
    // The button the operator pressed is gone: put focus on the first field.
    this.focusAfterRender(() => this.emailInput()?.nativeElement);
  }

  protected closeForm(): void {
    this.formOpen.set(false);
    this.email.set('');
    this.reason.set('');
    this.focusAfterRender(() => this.openButton()?.nativeElement);
  }

  /** Escape is Cancel, except while the request runs: its answer needs the form. */
  protected onEscape(event: Event): void {
    event.stopPropagation();
    if (!this.pending()) this.closeForm();
  }

  private focusAfterRender(target: () => HTMLElement | undefined): void {
    afterNextRender(() => target()?.focus(), { injector: this.injector });
  }

  protected onEmailInput(event: Event): void {
    this.email.set((event.target as HTMLInputElement).value);
  }

  protected onReasonInput(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
  }

  protected async submit(): Promise<void> {
    const email = this.email().trim();
    if (!email || this.pending()) return;

    const reason = this.reason().trim();
    this.failedMessage.set('');
    this.pending.set(true);
    try {
      const result = await this.api.provisionSeat(this.vendorId(), {
        email,
        ...(reason ? { reason } : {}),
      });
      this.provisioned.emit(result);
      this.closeForm();
      this.announce.emit(this.announcementFor(result));
    } catch (err) {
      this.failedMessage.set(messageForError(err));
      this.focusAfterRender(() => this.failedAlert()?.nativeElement);
    } finally {
      this.pending.set(false);
    }
  }

  /**
   * The announcement names what did NOT happen as well as what did. "Seat added"
   * alone would leave a screen-reader user to infer the badge state from a table
   * they have to go and read; the one thing an operator must be sure of here is
   * that provisioning did not verify the vendor.
   */
  private announcementFor(result: ProvisionVendorSeatResponse): string {
    const email = result.email;
    if (result.noop) {
      return $localize`:@@admin.vendors.provision.announce.noop:${email}:EMAIL: already holds this seat. Nothing changed.`;
    }
    return $localize`:@@admin.vendors.provision.announce.added:Seat added for ${email}:EMAIL:. No subscription was granted.`;
  }
}

/**
 * Each status the endpoint can return is something the operator can act on, so
 * each gets its own sentence. "Something went wrong" would strand them on the
 * two that matter most.
 *
 * The **503** is the one worth spelling out: `SUPABASE_SERVICE_ROLE_KEY` is
 * legitimately absent on local dev, so on those tiers it
 * is the DEFAULT outcome rather than an incident — the same copy the claim queue
 * carries for the same seam.
 */
function messageForError(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    if (err.status === 409) {
      return $localize`:@@admin.vendors.provision.error.conflict:That account cannot take this seat: it is either a site admin or already linked to a different vendor. One account belongs to one vendor.`;
    }
    if (err.status === 503) {
      return $localize`:@@admin.vendors.provision.error.unavailable:Seat provisioning is unavailable: the account service isn't configured on this environment. Nothing was changed.`;
    }
    if (err.status === 400) {
      return $localize`:@@admin.vendors.provision.error.invalid:Check the email address and keep the reason under ${REASON_MAX_LENGTH}:MAX: characters, then try again.`;
    }
    // AECI-2405: the account has a sign-in we could not confirm. Before the plain 403.
    if (err.status === 403 && apiErrorCode(err) === 'ACCOUNT_LOGIN_UNVERIFIED') {
      return $localize`:@@admin.vendors.provision.error.loginUnverified:This account has a sign-in we could not confirm. The seat was not granted. See the runbook.`;
    }
    if (err.status === 403) {
      return $localize`:@@admin.vendors.provision.error.forbidden:You do not have permission to add a seat to this vendor.`;
    }
    if (err.status === 404) {
      return $localize`:@@admin.vendors.provision.error.vendor:We could not find this vendor. Reload the page.`;
    }
  }
  return $localize`:@@admin.vendors.provision.error.failed:Something went wrong. Please try again.`;
}

/** The API error envelope's `error.code`, or null. */
function apiErrorCode(err: HttpErrorResponse): string | null {
  const body = err.error as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return typeof code === 'string' ? code : null;
}
