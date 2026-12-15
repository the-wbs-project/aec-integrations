import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  Directive,
  Injector,
  TemplateRef,
  afterNextRender,
  contentChild,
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

import { AecButton } from '../../shared/button/button';
import { AecIcon } from '../../shared/icon/icon';

/** How a dialog ended. `message` is what the page's live region says once it has closed. */
export interface AdminFormDialogResult {
  readonly message: string | null;
  /** The write lost a race (or changed the list): the host reloads before refocusing. */
  readonly reload: boolean;
}

/**
 * Marks the dialog's body: `<ng-template aecAdminDialogBody>…</ng-template>`. The body
 * is declared in the host, so its bindings and `viewChild` queries stay the host's.
 */
@Directive({ selector: 'ng-template[aecAdminDialogBody]' })
export class AdminDialogBody {
  readonly template = inject<TemplateRef<unknown>>(TemplateRef);
}

/**
 * Focus `id` once the page has rendered, but only when the operator has not moved on:
 * focus fell to the body. The CDK returns focus to the button that opened a dialog,
 * but a write can remove that row or swap its button, and a reload re-renders the list.
 */
export function refocusWhenDropped(
  document: Document,
  injector: Injector,
  ids: readonly (string | null | undefined)[],
): void {
  afterNextRender(
    () => {
      const active = document.activeElement;
      if (active && active !== document.body) return;
      for (const id of ids) {
        const el = id ? document.getElementById(id) : null;
        if (el) {
          el.focus();
          return;
        }
      }
    },
    { injector },
  );
}

/**
 * AECI-2483: the console's one dialog for a form opened from a row, a table or a card
 * (`DESIGN.md` "The Detached-Form Rule"). Extracted from the AECI-2482 Integrations tab
 * dialog (`vendors/vendor-integrations-panel.html`), so each console form behaves alike.
 *
 * - A Spartan `BrnDialog` that opens on its title (the Title-First Dialog Rule): the
 *   `<h2>` takes focus, then the optional subtitle and description, then the body.
 * - It cannot be dismissed while `busy`: the Close icon is disabled, Escape is stopped
 *   at the panel and `close()` does nothing. The backdrop never closes it.
 * - `finish(message)` closes it after a write. Its own polite region speaks first
 *   (the app root is `aria-hidden` while it is open), and `(closed)` hands the message
 *   to the host once the page is visible again, so the page's region says it once
 *   (AECI-2126).
 * - Focus returns to the opener through the CDK. When the opener is gone, the host
 *   calls `refocusWhenDropped` with its fallback ids from `(closed)`.
 *
 * The host keeps one instance at its section root, outside any `@for`, so a reload
 * cannot destroy it mid-write. It calls `open()` from the click handler, never from
 * an effect (NG0602), and keeps the row the dialog shows until `(closed)`.
 */
@Component({
  selector: 'aec-admin-form-dialog',
  imports: [
    BrnDialog,
    BrnDialogContent,
    BrnDialogTitle,
    BrnDialogDescription,
    BrnDialogClose,
    AecButton,
    AecIcon,
    NgTemplateOutlet,
  ],
  template: `
    <brn-dialog
      [role]="'alertdialog'"
      [autoFocus]="'first-heading'"
      [closeOnBackdropClick]="false"
      (closed)="onClosed()"
    >
      <ng-template brnDialogContent>
        <div
          class="aec-dialog max-h-[88vh] overflow-y-auto p-6 text-start md:p-8"
          [class]="wide() ? 'w-[min(94vw,40rem)]' : 'w-[min(92vw,36rem)]'"
          [attr.data-testid]="testId()"
          tabindex="-1"
          [attr.aria-busy]="busy() ? 'true' : null"
          (keydown.escape)="onEscape($event)"
        >
          <div class="flex items-start justify-between gap-4">
            <h2
              brnDialogTitle
              tabindex="-1"
              class="rounded-mark focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
            >
              {{ dialogTitle() }}
            </h2>
            <button
              aecButton
              variant="ghost"
              iconOnly
              brnDialogClose
              [disabled]="busy()"
              type="button"
              class="-me-3 -mt-2 shrink-0"
              i18n-aria-label="@@admin.formDialog.close"
              aria-label="Close"
            >
              <aec-icon name="x" decorative />
            </button>
          </div>
          @if (subtitle(); as sub) {
            <p class="mt-1 text-t-14 font-semibold text-(--text-primary)">
              {{ sub }}
              @if (subtitleDetail(); as detail) {
                <span class="block font-normal text-(--text-secondary)">{{ detail }}</span>
              }
            </p>
          }
          @if (description(); as text) {
            <p
              brnDialogDescription
              class="mt-3 max-w-prose text-sm leading-relaxed text-(--text-secondary)"
            >
              {{ text }}
            </p>
          }
          <div class="mt-6">
            @if (body(); as b) {
              <ng-container [ngTemplateOutlet]="b.template" />
            }
          </div>
          <p class="sr-only" role="status" aria-live="polite">{{ message() }}</p>
        </div>
      </ng-template>
    </brn-dialog>
  `,
})
export class AdminFormDialog {
  readonly dialogTitle = input.required<string>();
  /** The record the dialog acts on, in bold under the title. */
  readonly subtitle = input<string | null>(null);
  /** A second line under the subtitle, in secondary text. */
  readonly subtitleDetail = input<string | null>(null);
  /** What the action does. It becomes the dialog's accessible description. */
  readonly description = input<string | null>(null);
  /** A write is in flight: nothing closes the dialog. */
  readonly busy = input(false);
  /** The wider panel, for a body with several fields. */
  readonly wide = input(false);
  readonly testId = input('admin-form-dialog');

  /** The dialog has closed. The page is visible again, so the host may announce. */
  readonly closed = output<AdminFormDialogResult>();

  protected readonly body = contentChild(AdminDialogBody);
  /** The dialog's own live region. */
  protected readonly message = signal('');

  private readonly dialog = viewChild.required(BrnDialog);
  private result: AdminFormDialogResult = { message: null, reload: false };
  private isOpen = false;

  /** Open from the click handler, never from an effect (NG0602). */
  open(): void {
    this.result = { message: null, reload: false };
    this.message.set('');
    this.isOpen = true;
    this.dialog().open();
  }

  /** Cancel. Does nothing while a write is in flight. */
  close(): void {
    if (this.busy()) return;
    this.dialog().close();
  }

  /** A write ended the dialog: speak in the dialog, close, and announce once closed. */
  finish(message: string, options: { reload?: boolean } = {}): void {
    this.result = { message, reload: options.reload === true };
    this.message.set(message);
    this.dialog().close();
  }

  /** Speak in the dialog's region without closing it (a child's search counts). */
  say(message: string): void {
    this.message.set(message);
  }

  /** The dialog is open, or closing. */
  opened(): boolean {
    return this.isOpen;
  }

  /** The CDK closes on Escape from a listener on the document. Stopping the event at
   *  the panel while a write is in flight keeps the dialog, and its answer, alive. */
  protected onEscape(event: Event): void {
    if (!this.busy()) return;
    event.stopPropagation();
    event.preventDefault();
  }

  protected onClosed(): void {
    const result = this.result;
    this.result = { message: null, reload: false };
    this.message.set('');
    this.isOpen = false;
    this.closed.emit(result);
  }
}

/** Shared by hosts: `document` and `injector` for `refocusWhenDropped`. */
export function injectRefocus(): (ids: readonly (string | null | undefined)[]) => void {
  const document = inject(DOCUMENT);
  const injector = inject(Injector);
  return (ids) => refocusWhenDropped(document, injector, ids);
}
