import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import type { ProductPairClaim } from '@aeci/shared';

import { AecIcon } from '../shared/icon/icon';
import { INFO_POP_STYLES } from '../shared/info-pop/info-pop-styles';

let nextId = 0;

/**
 * One rendered source line: who spoke and what they said. `stance` is `null`
 * when `who` already reads as a whole line ("Listed by AEC Integrations"),
 * which is how the AECi seed renders (AECI-1142). No note: none is
 * reader-facing (AECI-779, AECI-1139), so the API never sends one.
 */
interface ProvenanceEntry {
  readonly key: string;
  readonly who: string;
  readonly stance: string | null;
  readonly affirms: boolean;
}

/**
 * The **provenance affordance** for a claim, titled "Sources" for readers since
 * AECI-1142 (Stage 1.5 §8 — AECI-300; widened to
 * the four agreement states by `STAGE_2_ATTESTATIONS_SPEC.md` §4.3 — AECI-605).
 * A 44px info-icon trigger per `data_object` row (AECI-1798, the 44px floor; it was a
 * 24px `i` letter) opens a popover attributing the
 * claim to everyone who has spoken about it, and closing with a line that states
 * what is *missing* — the counterparty's silence, or the nature of the
 * disagreement. It shows stances only: no attestation note is public (AECI-1139).
 *
 * Attribution comes from each attestation's context-relative `attestor`
 * (`'aeci' | 'context' | 'other'`, resolved server-side by
 * `attestorForContext`) resolved against the two vendor names the pair page
 * already has. The component never re-derives which endpoint is which, and only
 * live attestations reach it — the read path filters `retracted_at IS NULL`, so
 * a withdrawn assertion neither votes nor renders here.
 *
 * The browser's own popover (`popovertarget`, AECI-2022), the same info pop-out as
 * the vendor page's Company facts (DESIGN.md "Info pop-out"). The source lines ship in
 * the server HTML for crawlers and no-JS readers, and the "i" opens them with no
 * script. Click, Enter or Space opens it, Escape or a click outside closes it, Tab
 * moves from the "i" into it, and closing returns focus to the "i". Every row has its
 * own trigger, so the panel id, its heading id and its anchor name come from a
 * per-instance counter. The popover surface is the one place a shadow is allowed under
 * DESIGN.md's borders-not-shadows rule. Cache-neutral: derives only from the claim
 * payload and the two vendor names.
 */
@Component({
  selector: 'aec-claim-provenance',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecIcon],
  styles: [INFO_POP_STYLES],
  template: `
    <button
      type="button"
      [attr.popovertarget]="panelId"
      [style.--aec-pop-anchor]="anchorName"
      data-testid="claim-provenance-trigger"
      class="aec-info-pop-trigger inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full
        text-(--text-secondary) transition-colors duration-fast ease-standard
        hover:bg-(--surface-sunken) hover:text-(--text-primary) focus-visible:outline-3
        focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
      [attr.aria-label]="ariaLabel()"
    >
      <aec-icon name="info" decorative [size]="5" />
    </button>

    <div
      [id]="panelId"
      popover
      role="dialog"
      [attr.aria-labelledby]="titleId"
      [style.--aec-pop-anchor]="anchorName"
      data-testid="claim-provenance-panel"
      class="aec-popover aec-info-pop space-y-3 p-4"
    >
      <!-- A <p>, not a heading: every row's panel is in the server HTML, and a
           heading here would add one "Sources" per row to the page outline. The
           title names the dialog through aria-labelledby. -->
      <p
        [id]="titleId"
        class="aec-overline text-(--text-secondary)"
        i18n="@@pair.claim.provenance.title"
      >
        Sources
      </p>

      <ul class="space-y-2">
        @for (e of entries(); track e.key) {
          <li class="space-y-1">
            <p class="text-sm font-semibold text-(--text-primary)">
              {{ e.who }}
              @if (e.stance) {
                <span
                  [class]="
                    'font-normal ' +
                    (e.affirms ? 'text-(--text-secondary)' : 'text-(--status-error)')
                  "
                  >{{ e.stance }}</span
                >
              }
            </p>
          </li>
        }
      </ul>

      <p class="text-xs leading-relaxed text-(--text-secondary)">{{ closing() }}</p>
    </div>
  `,
})
export class ClaimProvenance {
  private readonly uid = ++nextId;
  protected readonly panelId = `claim-sources-${this.uid}`;
  protected readonly titleId = `claim-sources-title-${this.uid}`;
  protected readonly anchorName = `--claim-sources-${this.uid}`;

  readonly claim = input.required<ProductPairClaim>();

  /** The context product's vendor name, for attributing a `context` attestor.
   *  `null` when the product has no `product_vendors` row — the entry then falls
   *  back to a generic phrasing rather than rendering an empty name. */
  readonly contextVendorName = input<string | null>(null);
  /** The other product's vendor name, for attributing an `other` attestor. */
  readonly otherVendorName = input<string | null>(null);

  /**
   * AECI-2039. The claim sits on a Sync Service pair: the company that offers it
   * answers for its flows, and the two endpoint companies do not.
   */
  readonly syncService = input(false);
  /** AECI-2039. The company that offers the Sync Service pair (its owner), or `null`. */
  readonly offeredByName = input<string | null>(null);

  private offeredBy(): string {
    return (
      this.offeredByName() ??
      $localize`:@@pair.claim.provenance.who.offeredBy:The company that offers this integration`
    );
  }

  /** Resolve a vendor attestation's attributor into display copy. */
  private who(attestor: 'context' | 'other'): string {
    return attestor === 'context'
      ? (this.contextVendorName() ?? $localize`:@@pair.claim.provenance.who.context:This company`)
      : (this.otherVendorName() ?? $localize`:@@pair.claim.provenance.who.other:The other company`);
  }

  /**
   * One line per attestation, in plain words (AECI-1142). A vendor line reads
   * "{Vendor} confirms this" or "{Vendor} says this is not accurate". The AECi seed
   * reads "Listed by AEC Integrations": AECi never votes (§3.4), so its line says
   * who listed the item rather than taking a side.
   */
  protected readonly entries = computed<ProvenanceEntry[]>(() => [
    ...this.claim().attestations.map((a) => {
      const denies = $localize`:@@pair.claim.provenance.stance.denies:says this is not accurate`;
      if (a.attestor === 'aeci') {
        return a.asserted
          ? {
              key: a.source,
              who: $localize`:@@pair.claim.provenance.aeciListed:Listed by AEC Integrations`,
              stance: null,
              affirms: true,
            }
          : {
              key: a.source,
              who: $localize`:@@pair.claim.provenance.who.aeci:AEC Integrations`,
              stance: denies,
              affirms: false,
            };
      }
      return {
        key: a.source,
        who: this.who(a.attestor),
        stance: a.asserted
          ? $localize`:@@pair.claim.provenance.stance.affirms:confirms this`
          : denies,
        affirms: a.asserted,
      };
    }),
    // AECI-2039: the owner's answer is not an attestation row on the wire. The
    // agreement carries it, so the line is drawn from that.
    ...(this.claim().agreement === 'owner_confirmed'
      ? [
          {
            key: 'owner',
            who: this.offeredBy(),
            stance: $localize`:@@pair.claim.provenance.stance.affirms:confirms this`,
            affirms: true,
          },
        ]
      : []),
  ]);

  /** The closing line carries the honest part: what nobody has said yet. */
  protected readonly closing = computed<string>(() => {
    switch (this.claim().agreement) {
      case 'confirmed':
        return $localize`:@@pair.claim.provenance.closing.confirmed:Both companies confirm this.`;
      case 'single_source': {
        const silent = this.silentVendorName();
        return silent
          ? $localize`:@@pair.claim.provenance.closing.singleSource:${silent}:vendor: has not answered yet. Only one company has confirmed this.`
          : $localize`:@@pair.claim.provenance.closing.singleSource.unattributed:The other company has not answered yet. Only one company has confirmed this.`;
      }
      case 'conflict': {
        // Name both companies when there are two distinct names. One company owning
        // both endpoints, or a missing vendor row, falls back to the generic line
        // rather than "Autodesk and Autodesk" or an empty name.
        const a = this.contextVendorName();
        const b = this.otherVendorName();
        return a && b && a !== b
          ? $localize`:@@pair.claim.provenance.closing.conflict.named:${a}:contextVendor: and ${b}:otherVendor: disagree about this. We show both answers and do not take sides.`
          : $localize`:@@pair.claim.provenance.closing.conflict:The two companies disagree about this. We show both answers and do not take sides.`;
      }
      case 'owner_confirmed': {
        const name = this.offeredByName();
        return name
          ? $localize`:@@pair.claim.provenance.closing.ownerConfirmed.runs:${name}:vendor: offers and runs this integration, so it confirms what moves.`
          : $localize`:@@pair.claim.provenance.closing.ownerConfirmed.runs.unattributed:The company that offers and runs this integration confirms what moves.`;
      }
      default: {
        if (this.syncService()) {
          // AECI-2039: the endpoint companies cannot answer on a Sync Service pair.
          const name = this.offeredByName();
          return name
            ? $localize`:@@pair.claim.provenance.closing.unverified.syncService:${name}:vendor:, which offers this integration, has not confirmed this yet.`
            : $localize`:@@pair.claim.provenance.closing.unverified.syncService.unattributed:The company that offers this integration has not confirmed this yet.`;
        }
        return $localize`:@@pair.claim.provenance.closing.unverified:Neither company has confirmed this yet.`;
      }
    }
  });

  /** For `single_source`: the endpoint that has *not* spoken. Derived from which
   *  side the live attestations came from, so the copy can name the silence. */
  private silentVendorName(): string | null {
    const spoke = new Set(this.claim().attestations.map((a) => a.attestor));
    if (!spoke.has('other')) return this.otherVendorName();
    if (!spoke.has('context')) return this.contextVendorName();
    return null;
  }

  protected readonly ariaLabel = computed<string>(() => {
    const name = this.claim().data_object_name;
    return $localize`:@@pair.claim.provenance.aria:Sources for ${name}:name:`;
  });
}
