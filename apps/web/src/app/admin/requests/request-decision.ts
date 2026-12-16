import { Component, input, output } from '@angular/core';

import { AecButton } from '../../shared/button/button';

/** One decision an open request offers: an opener and the dialog it opens. */
export interface RequestDecisionOption {
  /** Stable key, also the opener's id suffix (`{idBase}-{key}`). */
  readonly key: string;
  /** `accept` confirms with no field; `decline` needs a reason. */
  readonly kind: 'accept' | 'decline';
  /** The opener's label ("Resolve", "Approve", "Decline"). */
  readonly label: string;
  /** The dialog's title ("Decline the early unassign of …"). */
  readonly formLabel: string;
  /** What the decision does, in one or two sentences. The dialog's description, read
   *  with its title before anything else in it. */
  readonly summary: string;
  readonly confirmLabel: string;
  /** The confirm reads this while the decision runs ("Rejecting…"). */
  readonly busyLabel: string;
  /** The opener is blocked; the row says why. */
  readonly disabled?: boolean;
  /**
   * An optional note on an accept (AECI-1948: the corrections section's Resolve, whose
   * note is emailed to the sender). The panel then shows a textarea that may be left
   * empty, under this label and hint, and emits the note as `reason`. Ignored on a
   * decline, whose reason is always required. `required` (AECI-2452: the move request
   * section's "Move it", an AECi override whose reason the owner reads) makes the
   * field required, with the decline's rule: empty sends nothing and keeps focus.
   */
  readonly note?: { readonly label: string; readonly hint: string; readonly required?: boolean };
}

/** What `(confirmed)` emits: the decision and its trimmed reason. On an accept it is
 *  the optional note, `''` when none was written or the accept takes none. */
export interface RequestDecisionChoice {
  readonly key: string;
  readonly reason: string;
}

/**
 * AECI-1950: the one decision of every section on `/admin/requests` (Chris's ruling,
 * option A, 2026-12-03; `docs/ADMIN_PANEL_SPEC.md` §5.17a). Since AECI-2483 it is two
 * pieces, because a form opened from a row opens in a dialog (`DESIGN.md` "The
 * Detached-Form Rule"):
 *
 * - `RequestDecision` (this component): the row's openers. Each decision is a
 *   secondary button with `aria-haspopup="dialog"`, described by the request's name.
 *   A click emits `(opened)` with the key. The section opens its dialog from that
 *   handler, never from an effect (NG0602).
 * - `RequestDecisionPanel` (`request-decision-panel.ts`): the dialog's body. It sits in
 *   the section's one `aec-admin-form-dialog`, at the section root, outside the row
 *   loop, so the decided row's re-render or a reload cannot destroy it mid-write.
 *
 * **What it always does.** No decision acts on one click: every opener opens a dialog
 * titled with the decision (`formLabel`), whose description says what it does
 * (`summary`). The dialog opens on its title, so the consequence is heard before the
 * confirm. A decline always takes a reason. An empty reason sends nothing, shows
 * "Enter a reason" and moves focus to the field. Cancel and Escape close the dialog
 * and return focus to the opener. Escape that closes an open list inside the panel
 * (the product picker's) is left to that list. Nothing closes the dialog while the
 * decision runs.
 *
 * **What the section owns.** The write and everything after it. Fields of its own are
 * projected into the panel before the reason (the product picker, the move's name and
 * internal note). On a refusal it sets the panel's `error` and focuses
 * `{idBase}-error`, and the dialog stays open. On success it calls `finish(message)`:
 * the dialog closes, then `(closed)` marks the row decided, the section's one polite
 * region announces, and focus goes to the row's outcome line. A lost race (another
 * admin decided first) calls `finish(message, { reload: true })`: the dialog closes,
 * the section announces and reloads.
 */
@Component({
  selector: 'aec-request-decision',
  imports: [AecButton],
  templateUrl: './request-decision.html',
  host: { class: 'flex flex-wrap items-center gap-3' },
})
export class RequestDecision {
  /** The prefix of every opener id, unique per row (`request-{id}`). */
  readonly idBase = input.required<string>();
  /** Id of the element that names the request, so each button says which one it decides. */
  readonly describedBy = input.required<string>();
  readonly options = input.required<readonly RequestDecisionOption[]>();

  /** A decision was chosen: its key. The section opens the dialog from this handler. */
  readonly opened = output<string>();

  protected start(option: RequestDecisionOption): void {
    if (option.disabled) return;
    this.opened.emit(option.key);
  }
}
