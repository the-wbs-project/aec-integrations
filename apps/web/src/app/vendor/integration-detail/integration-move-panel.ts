import { Component, input, output } from '@angular/core';

import { AecButton } from '../../shared/button/button';

/**
 * "Change product" in the Settings section, above Retire (AECI-2453,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.10, §6.17.7, §6.17.12). The same bordered
 * panel and the same secondary opener as Retire, so the two settings read alike.
 * The opener only asks the page to open the wizard. The page owns the dialog, at
 * its root, so a list refresh cannot destroy it mid-move.
 */
@Component({
  selector: 'aec-integration-move-panel',
  imports: [AecButton],
  host: { class: 'block' },
  template: `
    <div
      [class]="framed() ? 'rounded-panel border border-(--border-default) p-4 text-sm' : 'text-sm'"
      data-testid="settings-move"
    >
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
        (click)="openMove.emit(trigger)"
        data-testid="move-open"
        i18n="@@vendor.move.open"
      >
        Change product
      </button>
    </div>
  `,
})
export class IntegrationMovePanel {
  /**
   * The endpoint page's Settings are bordered panels (`integration-settings.ts`), so
   * the opener is one too. The owned row's page shows Retire as a bare button under
   * the section heading, so there the opener is bare as well: no card inside a card.
   */
  readonly framed = input(true);

  /** The opener was pressed. Carries the button, which the dialog returns focus to. */
  readonly openMove = output<HTMLButtonElement>();
}
