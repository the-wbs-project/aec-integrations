import { Component, input } from '@angular/core';

import { COPY, type ClaimView } from './integration-pair.fixtures';
import { INFO_POP_STYLES } from '../../shared/info-pop/info-pop-styles';

let nextId = 0;

/**
 * The **AECi-annotated provenance affordance** (spec §8): a small info trigger
 * per claim that opens a popover attributing the claim to AECi, plus the honest
 * "not yet vendor-confirmed" closing line. No note: none is public (AECI-779,
 * AECI-1139), so this sandbox does not model one either. Sole
 * owner of the provenance copy so it can't drift.
 *
 * The browser's own popover (`popovertarget`), the same info pop-out as the live
 * pair page's `products/claim-provenance.ts` (AECI-2022, DESIGN.md "Info pop-out"):
 * the copy is in the server HTML and the trigger opens it with no script. Each
 * instance takes its own panel id and anchor name from a counter.
 *
 * Prototype-only (AECI-289).
 */
@Component({
  selector: 'app-ip-claim-provenance',
  styles: [INFO_POP_STYLES],
  template: `
    <button
      type="button"
      [attr.popovertarget]="panelId"
      [style.--aec-pop-anchor]="anchorName"
      class="aec-info-pop-trigger inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full
        text-(--text-tertiary) transition-colors hover:bg-(--surface-sunken)
        hover:text-(--text-secondary) focus-visible:outline-2 focus-visible:outline-offset-2
        focus-visible:outline-(--accent-primary)"
      [attr.aria-label]="copy.provenanceAria(claim().dataObjectName)"
    >
      <span aria-hidden="true" class="text-xs font-semibold">i</span>
    </button>

    <div
      [id]="panelId"
      popover
      role="dialog"
      [attr.aria-labelledby]="titleId"
      [style.--aec-pop-anchor]="anchorName"
      class="aec-popover aec-info-pop space-y-2 p-4"
    >
      <p [id]="titleId" class="aec-overline text-(--text-tertiary)">
        {{ copy.provenanceTitle }}
      </p>
      <p class="text-sm font-medium text-(--text-primary)">{{ copy.provenancePrimary }}</p>
      <p class="text-xs leading-relaxed text-(--text-tertiary)">{{ copy.provenanceClosing }}</p>
    </div>
  `,
})
export class ClaimProvenance {
  readonly claim = input.required<ClaimView>();
  protected readonly copy = COPY;

  private readonly uid = ++nextId;
  protected readonly panelId = `ip-claim-sources-${this.uid}`;
  protected readonly titleId = `ip-claim-sources-title-${this.uid}`;
  protected readonly anchorName = `--ip-claim-sources-${this.uid}`;
}
