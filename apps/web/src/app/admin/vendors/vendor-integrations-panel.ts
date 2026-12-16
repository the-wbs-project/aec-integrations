import { DatePipe, DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  InjectionToken,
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
  ADMIN_RETIRE_REASON_MAX,
  type AdminMoveIntegrationResponse,
  type AdminVendorIntegrationRow,
} from '@aeci/shared';

import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { AdminVendorsApi } from './admin-vendors-api';
import { AdminIntegrationMove } from './integration-move-control';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { AecButton } from '../../shared/button/button';
import { Chip, type ConsoleChipTone } from '../../shared/chip/chip';
import { AecIcon } from '../../shared/icon/icon';
import {
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { CONSOLE_CAPTION_CLASS, CONSOLE_TABLE } from '../console/console-table';
import { adminStatusTone } from '../console/status-tones';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import {
  VENDOR_ACTIONS_CLASS,
  VENDOR_FIELD_CLASS,
  VENDOR_FORM_CLASS,
} from './vendor-console-classes';
import { STANDALONE_LINK_CLASS } from '../../vendor/components/vendor-docs-link';
import {
  CONSOLE_FAILED_TEXT_CLASS,
  CONSOLE_LOAD_FAILED_CLASS,
  CONSOLE_STATUS_LINE_CLASS,
} from '../console/console-detail';

/** Rows per fetch. The API caps a page at 100; a vendor owning more is told so. */
export const INTEGRATIONS_PAGE_SIZE = 100;

/**
 * Open one row's retire (or restore) dialog once the list loads: the row's id.
 * Provided ONLY by the dev preview (`/preview/admin-vendor-integrations?retire=<id>`,
 * AECI-1091) so the design detector and the axe pass can see the open dialog without
 * an admin session. Nothing in the product provides it.
 */
export const ADMIN_RETIRE_FORM_START_OPEN = new InjectionToken<string | null>(
  'ADMIN_RETIRE_FORM_START_OPEN',
);

type Mode = 'retire' | 'restore' | 'move';

/**
 * The Integrations tab on `/admin/vendors/:id` (AECI-1046 / `ADMIN_PANEL_SPEC.md`
 * §5.7): the vendor-held integrations this vendor owns, and the admin retire and
 * restore of one.
 *
 * Why here: there is no admin integration page, and the vendor page is where an
 * operator already acts on a vendor's account. The list is scoped to rows the admin
 * write accepts (vendor-held), so every action offered is one the API will take.
 *
 * The action is a second, explicit step, as the portal's owner retire is. Since
 * AECI-2482 each row's button opens a dialog (`DESIGN.md` "The Detached-Form Rule"),
 * never a form under the row. It is one Spartan `BrnDialog` at the panel's root, so a
 * list reload cannot destroy it. It opens on its title (the Title-First Dialog Rule)
 * and cannot be dismissed while it sends: Escape is contained, the backdrop never
 * closes it, and Close and Cancel are disabled. Retire and Restore hold a required
 * reason shown to the vendor and an optional internal note that is never shown
 * (AECI-1159), and only the dialog's own submit sends the request. Writes are
 * pessimistic: the row changes when the server answers. While the dialog is open the
 * CDK hides the page, so the dialog keeps its own polite region. The outcome goes to
 * the page's one live region through `announce` once the dialog has closed
 * (AECI-2126), and focus returns to the row's button. The write's audit row files
 * under the integration, not the vendor, so this page's Audit trail tab does not
 * show it.
 *
 * Restore is offered only on an AECi retire. An owner retire is the owner's to undo
 * (ruled 2026-09-22), so that row says so and offers nothing.
 *
 * Since AECI-1091 the list also carries the vendor's vendor-held evidenced pairs
 * (`anchor: 'evidenced_pair'`). A pair row names the connector it is delivered
 * through, and its retire dialog says the row stops counting on that connector too.
 * The action and the route are the same.
 *
 * Since AECI-2452 a live row also offers **Move**: the AECi move of §4.9.9, through
 * `AdminIntegrationMove` inside the same dialog, which checks the move and then
 * confirms it in the shared danger form (§5.0d). After a move the list reloads,
 * because the row's products changed.
 */
@Component({
  selector: 'aec-vendor-integrations-panel',
  imports: [
    AdminIntegrationMove,
    AecButton,
    AecFormSubmit,
    AecIcon,
    BrnDialog,
    BrnDialogClose,
    BrnDialogContent,
    BrnDialogDescription,
    BrnDialogTitle,
    Chip,
    DatePipe,
    NewTabIcon,
  ],
  templateUrl: './vendor-integrations-panel.html',
})
export class VendorIntegrationsPanel {
  readonly vendorId = input.required<string>();
  readonly announce = output<string>();

  // AECI-2112: the console table recipe (mock-up 14) and the shared form classes.
  protected readonly t = CONSOLE_TABLE;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly linkClass = STANDALONE_LINK_CLASS;
  protected readonly statusLineClass = CONSOLE_STATUS_LINE_CLASS;
  protected readonly loadFailedClass = CONSOLE_LOAD_FAILED_CLASS;
  protected readonly failedTextClass = CONSOLE_FAILED_TEXT_CLASS;
  protected readonly formClass = VENDOR_FORM_CLASS;
  protected readonly fieldClass = VENDOR_FIELD_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly failedClass = QUEUE_FAILED_CLASS;
  protected readonly actionsClass = VENDOR_ACTIONS_CLASS;

  /** The status chip's tone. Exhaustive over `retired_by`: a new value fails to compile. */
  protected statusTone(row: AdminVendorIntegrationRow): ConsoleChipTone {
    const by = row.retired_by;
    switch (by) {
      case 'aeci':
        return adminStatusTone('retiredByAeci');
      case 'owner':
        return adminStatusTone('retiredByOwner');
      case null:
        return adminStatusTone('live');
      default: {
        const unreachable: never = by;
        return unreachable;
      }
    }
  }

  private readonly api = inject(AdminVendorsApi);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly startOpenId = inject(ADMIN_RETIRE_FORM_START_OPEN, { optional: true }) ?? null;

  protected readonly rows = signal<readonly AdminVendorIntegrationRow[]>([]);
  protected readonly total = signal(0);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);

  /** The row and action the dialog is showing. Kept until `(closed)`, so the content
   *  does not vanish while the dialog closes. */
  protected readonly dialogFor = signal<{ row: AdminVendorIntegrationRow; mode: Mode } | null>(
    null,
  );
  protected readonly reason = signal('');
  /** AECI-1159: AECi's own note. Never shown to a vendor. */
  protected readonly internalNote = signal('');
  /** The retire or restore is sending. */
  protected readonly pending = signal(false);
  /** The move is sending (`AdminIntegrationMove`'s `busyChange`). */
  protected readonly moveBusy = signal(false);
  /** Any write in the dialog is in flight: Escape, Close and Cancel wait for it. */
  protected readonly busy = computed(() => this.pending() || this.moveBusy());
  protected readonly formError = signal<string | null>(null);
  /** The dialog's own live region (the app root is `aria-hidden` while it is open). */
  protected readonly dialogMessage = signal('');

  protected readonly reasonMax = ADMIN_RETIRE_REASON_MAX;
  protected readonly perPage = INTEGRATIONS_PAGE_SIZE;
  protected readonly truncated = computed(() => this.total() > this.rows().length);

  private readonly reasonEl = viewChild<ElementRef<HTMLTextAreaElement>>('reasonInput');
  private readonly dialog = viewChild(BrnDialog);
  /** A write ended the dialog: `(closed)` hands this to the page's region. */
  private announceOnClose: string | null = null;
  /** The list reloads once the dialog has closed (after a move, or a lost race). */
  private reloadOnClose = false;
  /** The button that takes focus back once a reload has re-rendered the rows. */
  private refocusAfterLoad: string | null = null;
  /** The preview's start-open row opens once, not on every reload. */
  private startedOpen = false;

  constructor() {
    afterNextRender(() => void this.load());
  }

  protected async load(): Promise<void> {
    this.loading.set(true);
    this.failed.set(false);
    try {
      const res = await this.api.listIntegrations(this.vendorId(), {
        page: 1,
        perPage: INTEGRATIONS_PAGE_SIZE,
      });
      this.rows.set(res.data);
      this.total.set(res.total);
      const startOpen = res.data.find((row) => row.id === this.startOpenId);
      if (startOpen && !this.startedOpen && this.dialogFor() === null) {
        this.startedOpen = true;
        // Out of any reactive context: a dialog never opens from an effect (NG0602).
        afterNextRender(
          () => this.openDialog(startOpen, startOpen.retired_at ? 'restore' : 'retire'),
          { injector: this.injector },
        );
      }
    } catch {
      this.failed.set(true);
    } finally {
      this.loading.set(false);
    }
    const refocus = this.refocusAfterLoad;
    this.refocusAfterLoad = null;
    if (refocus) this.refocusIfDropped(refocus);
  }

  /**
   * Focus the row's button once the rows have rendered, but only when the operator has
   * not moved on: no dialog is open, and focus fell to the body. The CDK returns focus
   * to the button that opened the dialog, but a retire swaps Retire for Restore and a
   * reload re-renders every row, so that button can be gone.
   */
  private refocusIfDropped(id: string): void {
    afterNextRender(
      () => {
        if (this.dialogFor()) return;
        const active = this.document.activeElement;
        if (active && active !== this.document.body) return;
        this.document.getElementById(id)?.focus();
      },
      { injector: this.injector },
    );
  }

  protected pairLabel(row: AdminVendorIntegrationRow): string {
    return `${row.source.name} ↔ ${row.target.name}`;
  }

  protected statusLabel(row: AdminVendorIntegrationRow): string {
    if (row.retired_by === 'aeci') {
      return $localize`:@@admin.vendors.integrations.status.aeci:Retired by AEC Integrations`;
    }
    if (row.retired_by === 'owner') {
      return $localize`:@@admin.vendors.integrations.status.owner:Retired by the owner`;
    }
    return $localize`:@@admin.vendors.integrations.status.live:Live`;
  }

  /**
   * A row's Move, Retire or Restore. Runs inside the button's click (or after the
   * preview's first render), never from an effect (NG0602). The dialog returns focus
   * to the element that had it: the row's button.
   */
  protected openDialog(row: AdminVendorIntegrationRow, mode: Mode): void {
    this.reason.set('');
    this.internalNote.set('');
    this.formError.set(null);
    this.pending.set(false);
    this.moveBusy.set(false);
    this.dialogMessage.set('');
    this.announceOnClose = null;
    this.reloadOnClose = false;
    this.dialogFor.set({ row, mode });
    this.dialog()?.open();
  }

  /** Cancel, or the move's Cancel. Never while a write is in flight. */
  protected closeDialog(): void {
    if (this.busy()) return;
    this.dialog()?.close();
  }

  /** The CDK closes on Escape from a listener on the document. Stopping the event at
   *  the panel while a write is in flight keeps the dialog, and its answer, alive. */
  protected onDialogEscape(event: Event): void {
    if (!this.busy()) return;
    event.stopPropagation();
    event.preventDefault();
  }

  /**
   * The dialog has closed. The CDK has removed `aria-hidden` from the app root, so the
   * page's region can speak now (AECI-2126). Focus goes back to the row's button, after
   * the reload when there is one.
   */
  protected onDialogClosed(): void {
    const open = this.dialogFor();
    const message = this.announceOnClose;
    const reload = this.reloadOnClose;
    this.announceOnClose = null;
    this.reloadOnClose = false;
    this.dialogFor.set(null);
    this.dialogMessage.set('');
    this.pending.set(false);
    this.moveBusy.set(false);
    if (message) this.announce.emit(message);
    if (!open) return;
    const trigger = open.mode === 'move' ? this.moveTriggerId(open.row) : this.triggerId(open.row);
    if (reload) {
      this.refocusAfterLoad = trigger;
      void this.load();
    } else {
      this.refocusIfDropped(trigger);
    }
  }

  /** A child's message (the product search's counts). The dialog's region speaks it. */
  protected onChildAnnounce(message: string): void {
    if (this.dialogFor()) this.dialogMessage.set(message);
    else this.announce.emit(message);
  }

  /** A write ended the dialog: close it, and announce once it has closed. */
  private finish(message: string, reload: boolean): void {
    this.announceOnClose = message;
    this.reloadOnClose = reload;
    this.dialogMessage.set(message);
    this.dialog()?.close();
  }

  protected onReasonInput(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
  }

  protected onNoteInput(event: Event): void {
    this.internalNote.set((event.target as HTMLTextAreaElement).value);
  }

  protected async submit(row: AdminVendorIntegrationRow, mode: Mode): Promise<void> {
    // The move has its own form (`AdminIntegrationMove`), never this one.
    if (this.busy() || mode === 'move') return;
    const reason = this.reason().trim();
    if (!reason) {
      this.formError.set(
        $localize`:@@admin.vendors.integrations.reason.vendorRequired:Enter a reason for the vendor. The owner reads it in its portal messages.`,
      );
      this.reasonEl()?.nativeElement.focus();
      return;
    }
    this.pending.set(true);
    this.formError.set(null);
    try {
      const res = await this.api.setIntegrationRetired(row.id, mode, reason, this.internalNote());
      this.rows.update((rows) =>
        rows.map((r) =>
          r.id === row.id
            ? {
                ...r,
                retired_at: res.integration.retired_at,
                retired_by: res.integration.retired_by,
                updated_at: res.integration.updated_at,
              }
            : r,
        ),
      );
      this.pending.set(false);
      this.finish(
        mode === 'retire'
          ? $localize`:@@admin.vendors.integrations.announce.retired:Integration retired. It is off the public site, and the vendors on it were told.`
          : $localize`:@@admin.vendors.integrations.announce.restored:Integration restored. It is back on the public site.`,
        false,
      );
    } catch (err) {
      this.pending.set(false);
      const code = errorCode(err);
      // Someone else changed the row. Reload so the list shows the state that won.
      if (
        code === 'INTEGRATION_RETIRED' ||
        code === 'INTEGRATION_NOT_RETIRED' ||
        code === 'INTEGRATION_RETIRED_BY_OWNER' ||
        code === 'INTEGRATION_NOT_VENDOR_HELD' ||
        code === 'INTEGRATION_CHANGED_WHILE_SAVING'
      ) {
        this.finish(adminRetireErrorMessage(err), true);
      } else {
        this.formError.set(adminRetireErrorMessage(err));
        // The disabled confirm drops focus: move it to the refusal (AECI-1994).
        afterNextRender(() => this.document.getElementById(this.formId(row, 'error'))?.focus(), {
          injector: this.injector,
        });
      }
    }
  }

  /** The move's opener. Its own id, so focus returns to it, not to Retire. */
  protected moveTriggerId(row: AdminVendorIntegrationRow): string {
    return `admin-integration-move-action-${row.id}`;
  }

  protected onMoved(res: AdminMoveIntegrationResponse): void {
    const { a, b } = res.integration.products;
    this.moveBusy.set(false);
    this.finish(
      $localize`:@@admin.vendors.integrations.announce.moved:Integration moved. It is now between ${a.name}:A: and ${b.name}:B:, and the vendors were told.`,
      true,
    );
  }

  /** The dialog's title, by action. */
  protected dialogTitle(mode: Mode): string {
    switch (mode) {
      case 'move':
        return $localize`:@@admin.integrationMove.title:Move this integration as AEC Integrations`;
      case 'retire':
        return $localize`:@@admin.vendors.integrations.retire.title:Retire this integration as AEC Integrations?`;
      case 'restore':
        return $localize`:@@admin.vendors.integrations.restore.title:Restore this integration?`;
    }
  }

  protected triggerId(row: AdminVendorIntegrationRow): string {
    return `admin-integration-action-${row.id}`;
  }

  protected formId(row: AdminVendorIntegrationRow, key: string): string {
    return `admin-integration-${row.id}-${key}`;
  }
}

/** The `code` from the API's `{ error: { code } }` envelope, read structurally
 *  (see `http-status.ts` for why not `instanceof`). */
function errorCode(err: unknown): string | null {
  const inner = (err as { error?: { error?: { code?: unknown } } } | null)?.error?.error;
  return typeof inner?.code === 'string' ? inner.code : null;
}

/** One message per refusal the two admin routes can answer. */
export function adminRetireErrorMessage(err: unknown): string {
  switch (errorCode(err)) {
    case 'INTEGRATION_RETIRED':
      return $localize`:@@admin.vendors.integrations.error.retired:This integration is already retired. The list has been reloaded.`;
    case 'INTEGRATION_NOT_RETIRED':
      return $localize`:@@admin.vendors.integrations.error.notRetired:This integration is already live. The list has been reloaded.`;
    case 'INTEGRATION_RETIRED_BY_OWNER':
      return $localize`:@@admin.vendors.integrations.error.byOwner:The owner retired this integration, so only the owner can restore it. The list has been reloaded.`;
    case 'INTEGRATION_NOT_VENDOR_HELD':
      return $localize`:@@admin.vendors.integrations.error.notVendorHeld:AEC Integrations maintains this integration now, so change it through the review app, not here. The list has been reloaded.`;
    case 'INTEGRATION_CHANGED_WHILE_SAVING':
      return $localize`:@@admin.vendors.integrations.error.changed:This integration changed while you were saving. The list has been reloaded.`;
    case 'VALIDATION_FAILED':
      return $localize`:@@admin.vendors.integrations.error.validation:Enter a reason of up to 1,000 characters.`;
    case 'RATE_LIMITED':
      return $localize`:@@admin.vendors.integrations.error.rate:Too many requests in a short time. Wait a minute and try again.`;
    default:
      return $localize`:@@admin.vendors.integrations.error.generic:Could not save the change. Try again.`;
  }
}
