import { DatePipe } from '@angular/common';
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
} from '@angular/core';

import { AecButton } from '../../shared/button/button';
import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import { readVendorApiError } from '../vendor-api-error';

import { moveRequestProductsLine } from './integration-move-model';
import { IntegrationMoveRequestsState } from './integration-move-requests-state';

/** Which opener the panel shows: the owner's move, or another company's report. */
export type MovePanelMode = 'move' | 'report';

/**
 * "Change product" or "Report wrong product" in the Settings section, above Retire
 * (AECI-2453, AECI-2456, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.10, §6.17.7, §6.17.12).
 * The same bordered panel and the same secondary opener as Retire, so the settings
 * read alike. The opener only asks the page to open the wizard. The page owns the
 * dialog, at its root, so a list refresh cannot destroy it mid-move.
 *
 * ── AN OPEN REQUEST CLOSES THE WIZARD ───────────────────────────────────────
 * While the caller's company has an open request to AEC Integrations on this row
 * (§4.9.8), the panel shows that request, with its date and a Withdraw action, in
 * place of the opener. Withdraw follows the Messages pattern for a sent change
 * request (`vendor-contests-list.ts`): a secondary opener, an inline confirm with a
 * danger "Withdraw" and "Keep it", focus on the confirm, and back to the opener on
 * Keep it. After a withdraw the opener returns and takes focus.
 */
@Component({
  selector: 'aec-integration-move-panel',
  imports: [AecButton, DatePipe],
  host: { class: 'block' },
  template: `
    <div
      [class]="framed() ? 'rounded-panel border border-(--border-default) p-4 text-sm' : 'text-sm'"
      data-testid="settings-move"
    >
      @if (openRequest(); as request) {
        <div data-testid="move-request-open">
          <p
            tabindex="-1"
            class="font-semibold text-(--text-primary) focus:outline-none"
            data-testid="move-request-heading"
            i18n="@@vendor.move.panel.requested"
          >
            You asked AEC Integrations to move it
          </p>
          <p class="mt-1 max-w-prose text-(--text-secondary)">
            <span>{{ productsLine() }}</span>
            <span aria-hidden="true"> · </span>
            <ng-container i18n="@@vendor.move.panel.sent">Sent</ng-container>
            {{ request.created_at | date: 'mediumDate' }}
          </p>
          <p class="mt-1 max-w-prose text-(--text-secondary)" i18n="@@vendor.move.panel.waiting">
            Waiting for AEC Integrations. We will move it or tell you why not. You can't change the
            product again while this request is open.
          </p>
          @if (confirming()) {
            <!-- The Messages withdraw: the confirm is the danger button (DESIGN.md §5). -->
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <p
                class="basis-full text-sm text-(--text-primary)"
                i18n="@@vendor.move.panel.withdraw.confirm"
              >
                Withdraw this request? You can send a new one later.
              </p>
              <button
                aecButton
                variant="danger"
                compact
                type="button"
                [disabled]="busy()"
                (click)="withdraw()"
                data-testid="move-request-withdraw-confirm"
              >
                @if (busy()) {
                  <span i18n="@@vendor.move.panel.withdrawing">Withdrawing…</span>
                } @else {
                  <span i18n="@@vendor.move.panel.withdraw.yes">Withdraw</span>
                }
              </button>
              <button
                aecButton
                variant="secondary"
                compact
                type="button"
                [disabled]="busy()"
                (click)="keep()"
                i18n="@@vendor.move.panel.withdraw.keep"
              >
                Keep it
              </button>
            </div>
          } @else {
            <button
              aecButton
              variant="secondary"
              compact
              type="button"
              [class]="'mt-3'"
              (click)="startWithdraw()"
              data-testid="move-request-withdraw"
              i18n="@@vendor.move.panel.withdraw"
            >
              Withdraw
            </button>
          }
        </div>
      } @else if (mode() === 'report') {
        <p class="font-semibold text-(--text-primary)" i18n="@@vendor.move.panel.report.title">
          Listed on the wrong product?
        </p>
        <p class="mt-1 max-w-prose text-(--text-secondary)" i18n="@@vendor.move.panel.report.body">
          Only the company that keeps this integration up to date can move it. Tell AEC Integrations
          which product it belongs on. You see what we found before anything is sent.
        </p>
        <button
          #trigger
          aecButton
          variant="secondary"
          compact
          type="button"
          [class]="'mt-3'"
          (click)="open(trigger)"
          data-testid="move-open"
          i18n="@@vendor.move.report"
        >
          Report wrong product
        </button>
      } @else {
        <p class="font-semibold text-(--text-primary)" i18n="@@vendor.move.panel.title">
          Move it to another product
        </p>
        <p class="mt-1 max-w-prose text-(--text-secondary)" i18n="@@vendor.move.panel.body">
          Use this when it is listed on the wrong product, such as a module instead of its platform.
          You see what changes before anything moves.
        </p>
        <button
          #trigger
          aecButton
          variant="secondary"
          compact
          type="button"
          [class]="'mt-3'"
          (click)="open(trigger)"
          data-testid="move-open"
          i18n="@@vendor.move.open"
        >
          Change product
        </button>
      }
      <!-- Outside the branches: a withdraw refused because AECi already decided swaps
           the open request for the opener, and the reason must stay readable. -->
      @if (error(); as message) {
        <p role="alert" class="mt-2 text-sm font-semibold text-(--text-primary)">
          {{ message }}
        </p>
      }
    </div>
  `,
})
export class IntegrationMovePanel {
  private readonly api = inject(VendorApi);
  private readonly requests = inject(IntegrationMoveRequestsState);
  private readonly announcer = inject(VendorPortalAnnouncer);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /**
   * The endpoint page's Settings are bordered panels (`integration-settings.ts`), so
   * the panel is one too. The owned row's page shows Retire as a bare button under
   * the section heading, so there the panel is bare as well: no card inside a card.
   */
  readonly framed = input(true);

  /** The row this panel is about. */
  readonly integrationId = input.required<string>();

  /** `move` for the owner, `report` for a company that makes one of the products. */
  readonly mode = input<MovePanelMode>('move');

  /** The opener was pressed. Carries the button, which the dialog returns focus to. */
  readonly openMove = output<HTMLButtonElement>();

  protected readonly openRequest = computed(() => this.requests.openFor(this.integrationId()));
  protected readonly productsLine = computed(() => {
    const r = this.openRequest();
    return r ? moveRequestProductsLine(r) : '';
  });

  protected readonly confirming = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  constructor() {
    afterNextRender(() => this.requests.ensureLoaded());
  }

  /** The opener: a withdraw message from before is stale once the wizard opens. */
  protected open(trigger: HTMLButtonElement): void {
    this.error.set(null);
    this.openMove.emit(trigger);
  }

  protected startWithdraw(): void {
    this.error.set(null);
    this.confirming.set(true);
    this.focusAfterRender('[data-testid="move-request-withdraw-confirm"]');
  }

  protected keep(): void {
    this.confirming.set(false);
    this.focusAfterRender('[data-testid="move-request-withdraw"]');
  }

  protected async withdraw(): Promise<void> {
    const request = this.openRequest();
    if (!request || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = await this.api.withdrawMoveRequest(request.id);
      this.busy.set(false);
      this.confirming.set(false);
      this.requests.put(res.request);
      this.announcer.announce(
        $localize`:@@vendor.move.panel.live.withdrawn:Request withdrawn. You can change the product again.`,
      );
      this.focusAfterRender('[data-testid="move-open"]');
    } catch (err) {
      this.busy.set(false);
      const info = readVendorApiError(err);
      if (info?.code === 'INTEGRATION_MOVE_REQUEST_NOT_OPEN' || info?.status === 404) {
        this.confirming.set(false);
        this.error.set(
          $localize`:@@vendor.move.panel.withdraw.notOpen:This request was already decided or closed. Messages shows where it stands.`,
        );
        await this.requests.reload();
        this.focusAfterRender('[data-testid="move-open"]');
        return;
      }
      this.error.set(
        $localize`:@@vendor.move.panel.withdraw.error:Could not withdraw the request. Try again.`,
      );
    }
  }

  /** Focus inside this panel once the next render has placed the target. */
  private focusAfterRender(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }
}
