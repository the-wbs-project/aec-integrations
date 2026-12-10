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
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  BrnDialog,
  BrnDialogClose,
  BrnDialogContent,
  BrnDialogDescription,
  BrnDialogTitle,
} from '@spartan-ng/brain/dialog';

import {
  INTEGRATION_EDIT_MAX_LENGTH,
  MOVE_REQUEST_NOTE_MAX,
  type IntegrationMoveCheckResponse,
  type IntegrationMoveProduct,
  type MoveIntegrationResponse,
  type VendorIntegrationMoveRequest,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';

import { AecButton } from '../../shared/button/button';
import {
  CHOICE_CARD_CLASS,
  CHOICE_INPUT_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { AecIcon } from '../../shared/icon/icon';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import {
  ProductCombobox,
  type ProductComboboxItem,
  type ProductComboboxSearch,
} from '../../shared/product-combobox/product-combobox';
import { readVendorApiError } from '../vendor-api-error';
import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import { VendorPortalStore } from '../vendor-portal-store';

import {
  MOVE_COUNTED_STEPS,
  moveAnotherTargets,
  moveBeforeAfter,
  existingRequestIdFromError,
  moveCheckFromError,
  movedContextSlug,
  moveFrameConflictText,
  moveIsRequest,
  moveNameHint,
  moveNameLockedText,
  moveNameProblem,
  moveNameStart,
  moveNameToSend,
  moveOutcomeLists,
  moveRefusalNotice,
  moveRequestProductsLine,
  moveRequestRefusalNotice,
  moveSides,
  moveStatusLines,
  moveStepName,
  moveStop,
  moveThroughNote,
  pairLine,
  type MovePrefill,
  type MoveStep,
  type MoveTarget,
} from './integration-move-model';
import type { MovePanelMode } from './integration-move-panel';
import { IntegrationMoveRequestsState } from './integration-move-requests-state';
import { IN_TEXT_LINK } from './integration-detail-styles';

const ID = 'vendor-move';

/**
 * Open the wizard on first paint for the row with this id. Provided ONLY by the dev
 * preview (`…/integrations/<id>?move=<id>`), so `npx impeccable detect` and the
 * screenshots can see the open dialog. Nothing in the product provides it.
 */
export const VENDOR_MOVE_WIZARD_START_OPEN = new InjectionToken<string | null>(
  'VENDOR_MOVE_WIZARD_START_OPEN',
);

/**
 * The "Change product" wizard (AECI-2453, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.10):
 * four steps, Pick, Status check, Outcome and Confirm, then a receipt.
 *
 * ── THE READ DECIDES ────────────────────────────────────────────────────────
 * Step 1 renders the pre-check read with no products named (§4.9.6): the row's two
 * products as choice cards. Steps 2 to 4 render the read for the proposed move:
 * `status` as a plain checklist, then `lane`, `reason` and `outcome`. The client
 * holds no lane logic. Lanes 1 and 2 end in the move ("Move it", or "Claim and move"
 * on an unclaimed row the caller owns). Lane 5 ends in the reason, with a link to the
 * record already on the new pair or to Restore. Lanes 3 and 4 end in a request to AEC
 * Integrations (AECI-2456, §4.9.8): step 3 says why AECi is needed and takes an
 * optional note, step 4 is "Send request", and the receipt says AECi will move it or
 * say why not. "Report wrong product" (a company that makes one of the products but
 * does not keep the integration up to date) opens this same dialog in `report` mode,
 * which only changes the title and description. The server decides the lane.
 *
 * ── A REFUSED REQUEST ───────────────────────────────────────────────────────
 * `INTEGRATION_MOVE_NOT_NEEDED` and the lane 5 codes carry the re-read check, so
 * step 3 re-renders from it. `INTEGRATION_MOVE_REQUEST_EXISTS` names the open request,
 * which step 3 then shows. A lost race re-reads the check.
 *
 * ── A REFUSED SAVE ──────────────────────────────────────────────────────────
 * Every lane refusal of the move write carries the re-read check in `error.details`
 * (AECI-2448). The dialog re-renders step 3 from it with one sentence on what
 * changed, never a generic error. The frame conflict carries none and has its own
 * sentence.
 *
 * ── THE SHARED DIALOG PATTERN ───────────────────────────────────────────────
 * The shell is the protest dialog's (`protest-form-dialog.ts`, `DESIGN.md` "The
 * Detached-Form Rule"): a Spartan `BrnDialog`, `role="alertdialog"` opening on its
 * title (the Title-First Dialog Rule), not dismissable while it sends. The paging is
 * the claim dialog's (`shared/claim-dialog/claim-dialog-flow.ts`): "Step n of 4 ·
 * name" over a progress bar, Back at the start of the footer and the primary at the
 * end, focus on the step heading at every change. The confirm follows `DESIGN.md`
 * Buttons: "Move it" is danger on lane 2, which clears other companies' answers and
 * requests for good, and primary on lane 1, which takes nothing away.
 *
 * ── ANNOUNCEMENTS ───────────────────────────────────────────────────────────
 * While the modal is open the CDK hides the shell, so the portal's one live region
 * cannot speak. The dialog keeps exactly one polite region of its own for step
 * changes and the product search's counts, as the seat invite dialog does
 * (`DESIGN.md` §Reviews, Messages, Changes and Seats). The result is announced through
 * `VendorPortalAnnouncer` once the dialog has closed (AECI-2126).
 *
 * The host places this at the page root, outside the entry it moves, so a list
 * refresh that drops the entry from this page cannot destroy the open dialog.
 * `open()` runs from a click only (NG0602).
 */
@Component({
  selector: 'aec-integration-move-dialog',
  imports: [
    BrnDialog,
    BrnDialogContent,
    BrnDialogClose,
    BrnDialogTitle,
    BrnDialogDescription,
    AecButton,
    AecFormSubmit,
    AecIcon,
    DatePipe,
    NewTabIcon,
    ProductCombobox,
    RouterLink,
  ],
  styles: [':host { display: contents; }'],
  template: `
    <brn-dialog
      [role]="'alertdialog'"
      [autoFocus]="'first-heading'"
      [disableClose]="busy()"
      (closed)="onClosed()"
    >
      <ng-template brnDialogContent>
        <div
          class="aec-dialog flex max-h-[88vh] w-[min(94vw,40rem)] flex-col"
          [attr.aria-busy]="busy() ? 'true' : null"
          data-testid="move-dialog"
        >
          <div class="flex items-start justify-between gap-4 px-6 pt-6 md:px-8 md:pt-8">
            <h2
              brnDialogTitle
              tabindex="-1"
              class="rounded-mark focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
            >
              @if (mode() === 'report') {
                <ng-container i18n="@@vendor.move.title.report">Report wrong product</ng-container>
              } @else {
                <ng-container i18n="@@vendor.move.title">Change product</ng-container>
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
              i18n-aria-label="@@vendor.move.close"
              aria-label="Close"
            >
              <aec-icon name="x" decorative />
            </button>
          </div>
          <p
            brnDialogDescription
            class="mt-1 max-w-prose px-6 text-sm text-(--text-secondary) md:px-8"
          >
            {{ description() }}
          </p>

          @if (stepNumber(); as n) {
            <div class="mt-4 border-b border-(--border-default) px-6 pb-4 md:px-8">
              <p class="text-xs font-semibold text-(--text-secondary)" data-testid="move-progress">
                <span i18n="@@vendor.move.progress">Step {{ n }} of {{ stepCount }}</span>
                <span aria-hidden="true"> · </span>
                <span>{{ stepName() }}</span>
              </p>
              <div
                class="mt-2 h-1 overflow-hidden rounded-full bg-(--surface-sunken)"
                aria-hidden="true"
              >
                <div
                  class="h-full rounded-full bg-(--accent-primary) transition-[width] duration-200 motion-reduce:transition-none"
                  [style.width.%]="(n / stepCount) * 100"
                ></div>
              </div>
            </div>
          }

          <div class="min-h-0 flex-1 overflow-y-auto px-6 py-6 md:px-8" data-testid="move-body">
            @switch (step()) {
              @case ('pick') {
                <h3 #stepHeading tabindex="-1" [class]="headingClass" i18n="@@vendor.move.pick.h">
                  Which product should change?
                </h3>
                @if (loadState() === 'loading') {
                  <p class="mt-3 text-sm text-(--text-secondary)" i18n="@@vendor.move.loading">
                    Loading the integration…
                  </p>
                } @else if (loadState() === 'failed') {
                  <p role="alert" [class]="errorClass" class="mt-3" i18n="@@vendor.move.loadFailed">
                    The integration could not be loaded.
                  </p>
                  <button
                    aecButton
                    variant="secondary"
                    compact
                    type="button"
                    [class]="'mt-3'"
                    (click)="loadInitial()"
                    i18n="@@vendor.move.retry"
                  >
                    Try again
                  </button>
                } @else if (initial(); as read) {
                  <fieldset class="mt-4">
                    <legend class="sr-only" i18n="@@vendor.move.pick.legend">
                      The product to change
                    </legend>
                    <div class="grid gap-3 sm:grid-cols-2">
                      @for (p of [read.status.products.a, read.status.products.b]; track p.id) {
                        <label [class]="choiceCard" [attr.data-move-side]="p.id">
                          <input
                            type="radio"
                            [name]="ids.side"
                            [class]="choiceInput"
                            [checked]="side() === p.id"
                            [attr.aria-invalid]="sideError() ? 'true' : null"
                            [attr.aria-describedby]="sideError() ? ids.sideError : null"
                            (change)="pickSide(p.id)"
                          />
                          <span class="min-w-0">
                            <span class="block break-words">{{ p.name }}</span>
                            @if (isMine(p.id)) {
                              <span
                                class="block text-xs font-normal text-(--text-secondary)"
                                i18n="@@vendor.move.pick.yours"
                                >Your company's product</span
                              >
                            }
                          </span>
                        </label>
                      }
                    </div>
                    @if (sideError()) {
                      <p [id]="ids.sideError" [class]="errorClass" class="mt-2">
                        {{ sideError() }}
                      </p>
                    }
                  </fieldset>

                  <div class="mt-6 space-y-1">
                    <label [for]="ids.search" [class]="labelClass" i18n="@@vendor.move.pick.new"
                      >New product</label
                    >
                    <p [id]="ids.searchHint" [class]="hintClass">{{ searchHint() }}</p>
                    @if (newProduct(); as np) {
                      <div
                        class="flex flex-wrap items-center justify-between gap-3 rounded-control border border-(--border-default) bg-(--surface-raised) px-3 py-2"
                        data-testid="move-new-product"
                      >
                        <span class="text-sm font-semibold text-(--text-primary)">{{
                          np.name
                        }}</span>
                        <button
                          aecButton
                          variant="secondary"
                          compact
                          type="button"
                          (click)="clearNewProduct()"
                          [attr.aria-label]="changeNewAria()"
                          i18n="@@vendor.move.pick.change"
                        >
                          Change
                        </button>
                      </div>
                    } @else {
                      <aec-product-combobox
                        [inputId]="ids.search"
                        [search]="search()"
                        [exclude]="excluded()"
                        [invalid]="!!newError()"
                        [describedBy]="
                          newError() ? ids.searchHint + ' ' + ids.newError : ids.searchHint
                        "
                        (picked)="pickNew($event)"
                        (announce)="say($event)"
                      />
                    }
                    @if (newError()) {
                      <p [id]="ids.newError" [class]="errorClass">{{ newError() }}</p>
                    }
                  </div>
                }
              }
              @case ('check') {
                <h3 #stepHeading tabindex="-1" [class]="headingClass" i18n="@@vendor.move.check.h">
                  What we found
                </h3>
                @if (check(); as c) {
                  <p class="mt-1 text-sm text-(--text-secondary)">{{ checkLede() }}</p>
                  <dl
                    class="mt-4 divide-y divide-(--border-default) border-y border-(--border-default) text-sm"
                    data-testid="move-status"
                  >
                    @for (line of statusLines(); track line.key) {
                      <div
                        class="grid gap-1 py-2.5 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:gap-4"
                        [class]="line.blocks ? blockingRow : ''"
                        [attr.data-status]="line.key"
                        [attr.data-blocks]="line.blocks ? 'true' : null"
                      >
                        <dt class="font-semibold text-(--text-primary)">{{ line.term }}</dt>
                        <dd
                          class="m-0 break-words"
                          [class]="
                            line.blocks
                              ? 'font-semibold text-(--text-primary)'
                              : 'text-(--text-secondary)'
                          "
                        >
                          {{ line.detail }}
                        </dd>
                      </div>
                    }
                  </dl>
                }
              }
              @case ('outcome') {
                <h3 #stepHeading tabindex="-1" [class]="headingClass">
                  @if (isRequest()) {
                    <ng-container i18n="@@vendor.move.request.outcome.h"
                      >Why AEC Integrations makes this move</ng-container
                    >
                  } @else {
                    <ng-container i18n="@@vendor.move.outcome.h">What the move does</ng-container>
                  }
                </h3>
                @if (refusal(); as notice) {
                  <p
                    class="mt-3 rounded-control border border-(--border-strong) bg-(--accent-warm) px-4 py-3 text-sm font-semibold text-(--text-primary)"
                    data-testid="move-refusal"
                  >
                    {{ notice }}
                  </p>
                }
                @if (existing(); as ex) {
                  <!-- §4.9.8: one open request per company and integration. A second
                       send shows the one already open. -->
                  <div
                    class="mt-3 max-w-prose rounded-control border border-(--border-default) px-4 py-3 text-sm"
                    data-testid="move-request-existing"
                  >
                    <p
                      class="font-semibold text-(--text-primary)"
                      i18n="@@vendor.move.request.existing"
                    >
                      Your company already asked AEC Integrations to move this integration.
                    </p>
                    @if (ex !== 'unknown') {
                      <p class="mt-1 text-(--text-secondary)">
                        <span>{{ existingLine() }}</span>
                        <span aria-hidden="true"> · </span>
                        <ng-container i18n="@@vendor.move.panel.sent">Sent</ng-container>
                        {{ ex.created_at | date: 'mediumDate' }}
                      </p>
                    }
                    <p
                      class="mt-1 text-(--text-secondary)"
                      i18n="@@vendor.move.request.existing.next"
                    >
                      It is waiting for AEC Integrations. To ask for something else, withdraw it in
                      Settings first.
                    </p>
                  </div>
                } @else if (frameConflict()) {
                  <p class="mt-3 max-w-prose text-sm text-(--text-primary)" data-testid="move-stop">
                    {{ frameConflictText }}
                  </p>
                } @else if (stop(); as s) {
                  <div class="mt-3 max-w-prose text-sm" data-testid="move-stop">
                    <p class="text-(--text-primary)">{{ s.text }}</p>
                    @if (s.kind === 'request') {
                      <div class="mt-4 space-y-1">
                        <label
                          [for]="ids.note"
                          [class]="labelClass"
                          i18n="@@vendor.move.request.note"
                          >Note for AEC Integrations (optional)</label
                        >
                        <p
                          [id]="ids.noteHint"
                          [class]="hintClass"
                          i18n="@@vendor.move.request.noteHint"
                        >
                          Say why it belongs on the new product, if it helps. The other company does
                          not see your note.
                        </p>
                        <textarea
                          [id]="ids.note"
                          rows="4"
                          [attr.maxlength]="noteMax"
                          [value]="note()"
                          (input)="setNote($event)"
                          [attr.aria-describedby]="ids.noteHint"
                          [class]="inputClass"
                          data-testid="move-request-note"
                        ></textarea>
                      </div>
                    }
                    @if (s.href) {
                      <p class="mt-3">
                        <a
                          [href]="s.href"
                          target="_blank"
                          rel="noopener"
                          [class]="inTextLink + ' whitespace-nowrap'"
                          data-testid="move-existing"
                          ><span i18n="@@vendor.move.stop.existing"
                            >See the integration already listed</span
                          ><aec-new-tab-icon
                        /></a>
                      </p>
                    }
                    @if (s.kind === 'restore') {
                      <button
                        aecButton
                        variant="secondary"
                        compact
                        type="button"
                        [class]="'mt-3'"
                        (click)="goToRestore()"
                        data-testid="move-go-restore"
                        i18n="@@vendor.move.stop.toRestore"
                      >
                        Go to Restore
                      </button>
                    }
                  </div>
                } @else if (lists(); as l) {
                  <div class="mt-4 grid gap-4">
                    <section [attr.aria-labelledby]="ids.stays" data-testid="move-stays">
                      <h4 [id]="ids.stays" [class]="listHeadingClass" i18n="@@vendor.move.stays">
                        Stays
                      </h4>
                      <ul class="mt-1.5 list-disc space-y-1 ps-5 text-sm text-(--text-primary)">
                        @for (text of l.stays; track $index) {
                          <li>{{ text }}</li>
                        } @empty {
                          <li
                            class="list-none text-(--text-secondary)"
                            i18n="@@vendor.move.nothing"
                          >
                            Nothing
                          </li>
                        }
                      </ul>
                    </section>
                    <section [attr.aria-labelledby]="ids.cleared" data-testid="move-cleared">
                      <h4
                        [id]="ids.cleared"
                        [class]="listHeadingClass"
                        i18n="@@vendor.move.cleared"
                      >
                        Is cleared
                      </h4>
                      <ul class="mt-1.5 list-disc space-y-1 ps-5 text-sm text-(--text-primary)">
                        @for (text of l.cleared; track $index) {
                          <li>{{ text }}</li>
                        } @empty {
                          <li
                            class="list-none text-(--text-secondary)"
                            i18n="@@vendor.move.nothing"
                          >
                            Nothing
                          </li>
                        }
                      </ul>
                    </section>
                    <section [attr.aria-labelledby]="ids.moves" data-testid="move-moves">
                      <h4 [id]="ids.moves" [class]="listHeadingClass" i18n="@@vendor.move.moves">
                        Moves to the new product
                      </h4>
                      <ul class="mt-1.5 list-disc space-y-1 ps-5 text-sm text-(--text-primary)">
                        @for (text of l.moves; track $index) {
                          <li>{{ text }}</li>
                        } @empty {
                          <li
                            class="list-none text-(--text-secondary)"
                            i18n="@@vendor.move.nothing"
                          >
                            Nothing
                          </li>
                        }
                      </ul>
                    </section>
                  </div>
                  <p
                    class="mt-4 max-w-prose text-sm text-(--text-secondary)"
                    i18n="@@vendor.move.address"
                  >
                    The old page address will send readers to the new page.
                  </p>
                  <p
                    class="mt-2 max-w-prose text-sm text-(--text-secondary)"
                    i18n="@@vendor.move.told"
                  >
                    The other companies that make these products are told about the move.
                  </p>
                  @if (throughNote(); as note) {
                    <p
                      class="mt-2 max-w-prose text-sm text-(--text-secondary)"
                      data-testid="move-through"
                    >
                      {{ note }}
                    </p>
                  }
                }
              }
              @case ('confirm') {
                <h3 #stepHeading tabindex="-1" [class]="headingClass">
                  @if (isRequest()) {
                    <ng-container i18n="@@vendor.move.request.confirm.h"
                      >Send this request?</ng-container
                    >
                  } @else {
                    <ng-container i18n="@@vendor.move.confirm.h">Move it now?</ng-container>
                  }
                </h3>
                @if (isRequest()) {
                  <p
                    class="mt-1 max-w-prose text-sm text-(--text-secondary)"
                    i18n="@@vendor.move.request.confirm.lede"
                  >
                    Nothing moves yet. AEC Integrations makes the move, or tells you why not.
                  </p>
                }
                @if (beforeAfter(); as ba) {
                  <dl class="mt-4 grid gap-3 text-sm" data-testid="move-before-after">
                    <div class="rounded-control border border-(--border-default) px-4 py-3">
                      <dt [class]="listHeadingClass" i18n="@@vendor.move.before">Before</dt>
                      <dd class="m-0 mt-1 break-words text-(--text-primary)">{{ ba.before }}</dd>
                    </div>
                    <div
                      class="rounded-control border border-(--border-strong) bg-(--surface-raised) px-4 py-3"
                    >
                      <dt [class]="listHeadingClass" i18n="@@vendor.move.after">After</dt>
                      <dd class="m-0 mt-1 break-words font-semibold text-(--text-primary)">
                        {{ ba.after }}
                      </dd>
                    </div>
                  </dl>
                }
                @if (!isRequest() && nameStart(); as ns) {
                  <!-- AECI-2481 (§4.9.15): the name, renamed for the new product in the
                       same step. Enter in the field confirms, as "Move it" does. -->
                  @if (ns.locked) {
                    <dl class="mt-4 text-sm" data-testid="move-name-locked">
                      <dt [class]="labelClass" i18n="@@vendor.move.name.label">Integration name</dt>
                      <dd class="m-0 mt-1 break-words font-semibold text-(--text-primary)">
                        @if (ns.value) {
                          {{ ns.value }}
                        } @else {
                          <ng-container i18n="@@vendor.move.name.none">No name</ng-container>
                        }
                      </dd>
                      <dd class="m-0 mt-1" [class]="hintClass" i18n="@@vendor.move.name.lockedHint">
                        AEC Integrations set this name, so the move keeps it.
                      </dd>
                    </dl>
                  } @else {
                    <form
                      method="dialog"
                      novalidate
                      class="mt-4 space-y-1"
                      (aecSubmit)="confirm()"
                      data-testid="move-name-form"
                    >
                      <label [for]="ids.name" [class]="labelClass" i18n="@@vendor.move.name.label"
                        >Integration name</label
                      >
                      <p [id]="ids.nameHint" [class]="hintClass" data-testid="move-name-hint">
                        {{ nameHint() }}
                      </p>
                      <input
                        [id]="ids.name"
                        type="text"
                        autocomplete="off"
                        [attr.maxlength]="nameMax"
                        [value]="nameDraft()"
                        (input)="setName($event)"
                        [attr.aria-invalid]="nameError() ? 'true' : null"
                        [attr.aria-describedby]="
                          nameError() ? ids.nameHint + ' ' + ids.nameError : ids.nameHint
                        "
                        [class]="inputClass"
                        data-testid="move-name"
                      />
                      @if (nameError(); as message) {
                        <p [id]="ids.nameError" [class]="errorClass">{{ message }}</p>
                      }
                    </form>
                  }
                }
                @if (check()?.lane === 2 && lists(); as l) {
                  <section
                    class="mt-4 rounded-control border border-(--status-error) px-4 py-3"
                    [attr.aria-labelledby]="ids.confirmClears"
                    data-testid="move-confirm-clears"
                  >
                    <h4
                      [id]="ids.confirmClears"
                      class="text-sm font-semibold text-(--text-primary)"
                      i18n="@@vendor.move.confirm.clears"
                    >
                      Moving it clears, and this cannot be undone:
                    </h4>
                    <ul class="mt-1.5 list-disc space-y-1 ps-5 text-sm text-(--text-primary)">
                      @for (text of l.cleared; track $index) {
                        <li>{{ text }}</li>
                      }
                    </ul>
                  </section>
                }
                @if (isRequest() && trimmedNote()) {
                  <dl class="mt-3 text-sm" data-testid="move-request-note-review">
                    <dt [class]="listHeadingClass" i18n="@@vendor.move.request.noteReview">
                      Your note
                    </dt>
                    <dd class="m-0 mt-1 break-words whitespace-pre-line text-(--text-primary)">
                      {{ trimmedNote() }}
                    </dd>
                  </dl>
                }
                @if (saveError(); as message) {
                  <p role="alert" [class]="errorClass" class="mt-4">{{ message }}</p>
                }
              }
              @case ('sent') {
                <h3 #stepHeading tabindex="-1" [class]="headingClass" i18n="@@vendor.move.sent.h">
                  Request sent
                </h3>
                <p
                  class="mt-2 max-w-prose text-sm text-(--text-primary)"
                  i18n="@@vendor.move.sent.line"
                >
                  AEC Integrations will move it or tell you why not.
                </p>
                <p
                  class="mt-2 max-w-prose text-sm text-(--text-secondary)"
                  i18n="@@vendor.move.sent.next"
                >
                  You can follow it in Messages. While it is open, it shows in this integration's
                  Settings, where you can withdraw it.
                </p>
              }
              @case ('done') {
                <h3 #stepHeading tabindex="-1" [class]="headingClass" i18n="@@vendor.move.done.h">
                  It moved
                </h3>
                @if (result(); as r) {
                  <p class="mt-2 max-w-prose text-sm text-(--text-primary)">{{ receiptLine() }}</p>
                  @if (r.integration.claimed_now) {
                    <p
                      class="mt-2 max-w-prose text-sm text-(--text-secondary)"
                      i18n="@@vendor.move.done.claimed"
                    >
                      Your company took it on first, so it now keeps its details up to date.
                    </p>
                  }
                  <p
                    class="mt-2 max-w-prose text-sm text-(--text-secondary)"
                    i18n="@@vendor.move.done.address"
                  >
                    The old page address now sends readers to the new page.
                  </p>
                  <ul class="mt-4 flex list-none flex-wrap gap-x-6 gap-y-2 p-0 text-sm">
                    <li>
                      <a
                        [routerLink]="portalPath()"
                        [class]="inTextLink"
                        (click)="leave()"
                        data-testid="move-open-integration"
                        i18n="@@vendor.move.done.open"
                        >Open the integration</a
                      >
                    </li>
                    <li>
                      <a
                        [href]="r.integration.pair_path"
                        target="_blank"
                        rel="noopener"
                        [class]="inTextLink + ' whitespace-nowrap'"
                        data-testid="move-public-page"
                        ><span i18n="@@vendor.move.done.public">View its public page</span
                        ><aec-new-tab-icon
                      /></a>
                    </li>
                  </ul>
                  @if (another().length > 0) {
                    <section
                      class="mt-6 border-t border-(--border-default) pt-4"
                      [attr.aria-labelledby]="ids.another"
                      data-testid="move-another"
                    >
                      <h4 [id]="ids.another" class="text-sm font-semibold text-(--text-primary)">
                        {{ anotherHeading() }}
                      </h4>
                      <p class="mt-1 text-sm text-(--text-secondary)">{{ anotherLede() }}</p>
                      <ul class="mt-3 list-none space-y-2 p-0">
                        @for (t of another(); track t.id) {
                          <li>
                            <button
                              aecButton
                              variant="secondary"
                              compact
                              type="button"
                              (click)="startAnother(t)"
                              [attr.data-move-another]="t.id"
                              [attr.aria-label]="anotherAria(t)"
                            >
                              {{ t.title }}
                            </button>
                          </li>
                        }
                      </ul>
                    </section>
                  }
                }
              }
            }
          </div>

          <div
            class="flex flex-wrap items-center justify-end gap-3 border-t border-(--border-default) px-6 py-4 md:px-8"
            data-testid="move-footer"
          >
            @switch (step()) {
              @case ('pick') {
                <button
                  aecButton
                  variant="secondary"
                  brnDialogClose
                  type="button"
                  [disabled]="busy()"
                  [class]="'me-auto'"
                  i18n="@@vendor.move.cancel"
                >
                  Cancel
                </button>
                <button
                  aecButton
                  type="button"
                  [disabled]="busy() || loadState() !== 'ready'"
                  (click)="continueFromPick()"
                  data-testid="move-continue"
                >
                  @if (busy()) {
                    <span i18n="@@vendor.move.checking">Checking…</span>
                  } @else {
                    <span i18n="@@vendor.move.continue">Continue</span>
                  }
                </button>
              }
              @case ('done') {
                <button
                  aecButton
                  brnDialogClose
                  type="button"
                  data-testid="move-done"
                  i18n="@@vendor.move.done"
                >
                  Done
                </button>
              }
              @case ('sent') {
                <button
                  aecButton
                  brnDialogClose
                  type="button"
                  data-testid="move-done"
                  i18n="@@vendor.move.done"
                >
                  Done
                </button>
              }
              @default {
                <button
                  aecButton
                  variant="secondary"
                  type="button"
                  [disabled]="busy()"
                  [class]="'me-auto'"
                  (click)="back()"
                  data-testid="move-back"
                  i18n="@@vendor.move.back"
                >
                  Back
                </button>
                @if (step() === 'confirm' && isRequest()) {
                  <button
                    aecButton
                    variant="primary"
                    type="button"
                    [disabled]="busy()"
                    (click)="sendRequest()"
                    data-testid="move-confirm"
                  >
                    @if (busy()) {
                      <span i18n="@@vendor.move.request.sending">Sending…</span>
                    } @else {
                      <span i18n="@@vendor.move.request.send">Send request</span>
                    }
                  </button>
                } @else if (step() === 'confirm') {
                  <button
                    aecButton
                    [variant]="check()?.lane === 2 ? 'danger' : 'primary'"
                    type="button"
                    [disabled]="busy()"
                    (click)="confirm()"
                    data-testid="move-confirm"
                  >
                    @if (busy()) {
                      <span i18n="@@vendor.move.moving">Moving…</span>
                    } @else if (check()?.status?.claim_and_move) {
                      <span i18n="@@vendor.move.claimAndMove">Claim and move</span>
                    } @else {
                      <span i18n="@@vendor.move.moveIt">Move it</span>
                    }
                  </button>
                } @else if (step() === 'outcome' && !canProceed()) {
                  <button
                    aecButton
                    variant="secondary"
                    brnDialogClose
                    type="button"
                    data-testid="move-close"
                    i18n="@@vendor.move.closeButton"
                  >
                    Close
                  </button>
                } @else {
                  <button
                    aecButton
                    type="button"
                    (click)="forward()"
                    data-testid="move-continue"
                    i18n="@@vendor.move.continue"
                  >
                    Continue
                  </button>
                }
              }
            }
          </div>

          <p class="sr-only" role="status" aria-live="polite" data-testid="move-live">
            {{ live() }}
          </p>
        </div>
      </ng-template>
    </brn-dialog>
  `,
})
export class IntegrationMoveDialog {
  private readonly api = inject(VendorApi);
  private readonly store = inject(VendorPortalStore);
  private readonly announcer = inject(VendorPortalAnnouncer);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly requests = inject(IntegrationMoveRequestsState);

  /** The product the page is routed under, for the receipt's portal link. */
  readonly routedProduct = input.required<{ readonly id: string; readonly slug: string }>();

  /** The dialog closed. The host restores focus when the trigger is gone. */
  readonly closed = output<void>();

  private readonly dialog = viewChild(BrnDialog);
  private readonly stepHeading = viewChild<ElementRef<HTMLElement>>('stepHeading');

  protected readonly ids = {
    side: `${ID}-side`,
    sideError: `${ID}-side-error`,
    search: `${ID}-search`,
    searchHint: `${ID}-search-hint`,
    newError: `${ID}-new-error`,
    stays: `${ID}-stays`,
    cleared: `${ID}-cleared`,
    moves: `${ID}-moves`,
    another: `${ID}-another`,
    confirmClears: `${ID}-confirm-clears`,
    note: `${ID}-note`,
    noteHint: `${ID}-note-hint`,
    name: `${ID}-name`,
    nameHint: `${ID}-name-hint`,
    nameError: `${ID}-name-error`,
  };

  protected readonly nameMax = INTEGRATION_EDIT_MAX_LENGTH.name;

  protected readonly noteMax = MOVE_REQUEST_NOTE_MAX;

  protected readonly stepCount = MOVE_COUNTED_STEPS.length;

  protected readonly target = signal<MoveTarget | null>(null);
  protected readonly step = signal<MoveStep>('pick');
  protected readonly loadState = signal<'loading' | 'ready' | 'failed'>('loading');
  /** The read with no products named: step 1. */
  protected readonly initial = signal<IntegrationMoveCheckResponse | null>(null);
  /** The read for the proposed move: steps 2 to 4. */
  protected readonly check = signal<IntegrationMoveCheckResponse | null>(null);
  protected readonly side = signal<string | null>(null);
  protected readonly newProduct = signal<ProductComboboxItem | null>(null);
  protected readonly sideError = signal<string | null>(null);
  protected readonly newError = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly refusal = signal<string | null>(null);
  protected readonly frameConflict = signal(false);
  protected readonly saveError = signal<string | null>(null);
  protected readonly result = signal<MoveIntegrationResponse | null>(null);
  protected readonly another = signal<readonly MoveTarget[]>([]);
  protected readonly live = signal('');
  /** The owner's move, or another company's "Report wrong product" (AECI-2456). */
  protected readonly mode = signal<MovePanelMode>('move');
  /** The optional note of a request (§4.9.8). */
  protected readonly note = signal('');
  /** The request the server says is already open, `'unknown'` when it is not listed. */
  protected readonly existing = signal<VendorIntegrationMoveRequest | 'unknown' | null>(null);
  /** The request just sent, for the receipt. */
  protected readonly sent = signal<VendorIntegrationMoveRequest | null>(null);

  private prefill: MovePrefill | null = null;
  private restoreAfterClose = false;
  private loadSeq = 0;

  /** Called from a click handler only (NG0602). */
  open(target: MoveTarget, prefill: MovePrefill | null = null, mode: MovePanelMode = 'move'): void {
    this.mode.set(mode);
    this.start(target, prefill);
    this.dialog()?.open();
  }

  private start(target: MoveTarget, prefill: MovePrefill | null): void {
    this.target.set(target);
    this.prefill = prefill;
    this.note.set('');
    this.existing.set(null);
    this.sent.set(null);
    this.step.set('pick');
    this.initial.set(null);
    this.check.set(null);
    this.side.set(null);
    this.newProduct.set(null);
    this.sideError.set(null);
    this.newError.set(null);
    this.busy.set(false);
    this.refusal.set(null);
    this.frameConflict.set(false);
    this.saveError.set(null);
    this.nameError.set(null);
    this.result.set(null);
    this.another.set([]);
    this.restoreAfterClose = false;
    void this.loadInitial();
  }

  protected async loadInitial(): Promise<void> {
    const target = this.target();
    if (!target) return;
    const seq = ++this.loadSeq;
    this.loadState.set('loading');
    try {
      const read = await this.api.moveCheck(target.id);
      if (seq !== this.loadSeq) return;
      this.initial.set(read);
      const pre = this.prefill;
      const { a, b } = read.status.products;
      if (pre && (pre.fromProductId === a.id || pre.fromProductId === b.id)) {
        this.side.set(pre.fromProductId);
        const unchanged = pre.fromProductId === a.id ? b : a;
        if (pre.toProduct.id !== unchanged.id) this.newProduct.set(pre.toProduct);
      }
      this.loadState.set('ready');
    } catch {
      if (seq !== this.loadSeq) return;
      this.loadState.set('failed');
    }
  }

  // ── Step 1 ────────────────────────────────────────────────────────────────

  private readonly mine = computed(
    () => new Set((this.store.me()?.products ?? []).map((p) => p.id)),
  );

  protected isMine(productId: string): boolean {
    return this.mine().has(productId);
  }

  /**
   * §4.9.2: an endpoint owner of a direct row may change its own side only to another
   * product it holds. The search then offers only its own products. That is the read's
   * own `404`, stated up front so the vendor is never offered a product it cannot pick.
   */
  private readonly ownSideOnly = computed(() => {
    const read = this.initial();
    const side = this.side();
    if (!read || !side) return false;
    const s = read.status;
    if (s.delivery !== 'direct' || s.caller_role !== 'owner') return false;
    const unchanged = side === s.products.a.id ? s.products.b.id : s.products.a.id;
    return this.isMine(side) && !this.isMine(unchanged);
  });

  protected readonly search = computed<ProductComboboxSearch>(() => {
    if (!this.ownSideOnly()) return (query) => this.api.searchProducts(query);
    const own = (this.store.me()?.products ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      logo_url: p.logo_url ?? null,
    }));
    return async (query) => {
      const needle = query.trim().toLowerCase();
      const data = own
        .filter((p) => p.name.toLowerCase().includes(needle))
        .sort((x, y) => compareText(x.name, y.name) || compareText(x.id, y.id));
      return { data };
    };
  });

  /** Both products already on the row, and the connector: a Sync Service's own product
   *  is never offered, as on its create form. */
  protected readonly excluded = computed(() => {
    const s = this.initial()?.status;
    if (!s) return [];
    return [s.products.a.id, s.products.b.id, ...(s.connector ? [s.connector.id] : [])];
  });

  protected readonly searchHint = computed(() =>
    this.ownSideOnly()
      ? $localize`:@@vendor.move.pick.hintOwn:Your company's products. Type at least two letters.`
      : $localize`:@@vendor.move.pick.hint:Any listed product. Type at least two letters.`,
  );

  protected pickSide(productId: string): void {
    const changed = this.side() !== productId;
    this.side.set(productId);
    this.sideError.set(null);
    // The own-side rule can change what the search offers, so a pick made under the
    // other side is cleared.
    if (changed && this.prefill === null) this.newProduct.set(null);
  }

  protected pickNew(product: ProductComboboxItem): void {
    this.newProduct.set(product);
    this.newError.set(null);
    this.say($localize`:@@vendor.move.live.picked:${product.name}:product: chosen.`);
  }

  protected clearNewProduct(): void {
    this.newProduct.set(null);
    this.prefill = null;
    afterNextRender(() => this.document.getElementById(this.ids.search)?.focus(), {
      injector: this.injector,
    });
  }

  protected readonly changeNewAria = computed(() => {
    const name = this.newProduct()?.name ?? '';
    return $localize`:@@vendor.move.pick.changeAria:Change the new product, ${name}:product:`;
  });

  protected async continueFromPick(): Promise<void> {
    if (this.busy()) return;
    const target = this.target();
    const side = this.side();
    const np = this.newProduct();
    this.sideError.set(
      side ? null : $localize`:@@vendor.move.pick.sideRequired:Choose the product to change.`,
    );
    this.newError.set(
      np ? null : $localize`:@@vendor.move.pick.newRequired:Choose the new product.`,
    );
    if (!target || !side || !np) {
      const firstBad = !side
        ? (this.document.querySelector<HTMLInputElement>(`input[name="${this.ids.side}"]`) ?? null)
        : this.document.getElementById(this.ids.search);
      firstBad?.focus();
      return;
    }
    this.busy.set(true);
    try {
      const read = await this.api.moveCheck(target.id, {
        from_product_id: side,
        to_product_id: np.id,
      });
      this.busy.set(false);
      this.check.set(read);
      this.goTo('check');
    } catch (err) {
      this.busy.set(false);
      const info = readVendorApiError(err);
      const name = np.name;
      this.newError.set(
        info && (info.status === 404 || info.status === 400)
          ? $localize`:@@vendor.move.pick.notOffered:${name}:product: cannot be chosen for this side. Pick another product.`
          : $localize`:@@vendor.move.pick.failed:The check could not run. Try again.`,
      );
      this.newProduct.set(null);
      afterNextRender(() => this.document.getElementById(this.ids.search)?.focus(), {
        injector: this.injector,
      });
    }
  }

  // ── Steps 2 to 4 ──────────────────────────────────────────────────────────

  protected readonly statusLines = computed(() => {
    const c = this.check();
    return c ? moveStatusLines(c) : [];
  });

  protected readonly checkLede = computed(() => {
    const c = this.check();
    if (!c) return '';
    const { from, to } = moveSides(c);
    const fromName = from.name;
    const toName = to?.name ?? '';
    return $localize`:@@vendor.move.check.lede:What is on the integration today, for a move from ${fromName}:from: to ${toName}:to:.`;
  });

  protected readonly stop = computed(() => {
    const c = this.check();
    return c ? moveStop(c) : null;
  });

  protected readonly lists = computed(() => {
    const c = this.check();
    return c ? moveOutcomeLists(c) : null;
  });

  protected readonly throughNote = computed(() => {
    const c = this.check();
    return c ? moveThroughNote(c) : null;
  });

  protected readonly beforeAfter = computed(() => {
    const c = this.check();
    return c ? moveBeforeAfter(c) : null;
  });

  /** Lanes 1 and 2 end in the move. Every other result ends on step 3. */
  protected readonly canMove = computed(() => {
    const lane = this.check()?.lane;
    return !this.frameConflict() && (lane === 1 || lane === 2);
  });

  /** Lanes 3 and 4 end in a request to AEC Integrations (AECI-2456, §4.9.8). */
  protected readonly isRequest = computed(() => moveIsRequest(this.check()));

  /** Step 3 goes on to step 4: a move, or a request when none is open already. */
  protected readonly canProceed = computed(
    () => this.canMove() || (this.isRequest() && !this.frameConflict() && this.existing() === null),
  );

  protected readonly trimmedNote = computed(() => this.note().trim());

  // ── The name (AECI-2481, §4.9.15) ───────────────────────────────────────────

  /** Where the name field starts for this move. Each read, "Move another" included,
   *  computes its own suggestion. */
  protected readonly nameStart = computed(
    () => {
      const c = this.check();
      return c ? moveNameStart(c) : null;
    },
    // A re-read that names the same start (a refusal re-renders step 3) keeps what the
    // vendor typed. A new name, lock or product resets the field.
    {
      equal: (x, y) =>
        x === y ||
        (x !== null &&
          y !== null &&
          x.current === y.current &&
          x.value === y.value &&
          x.locked === y.locked),
    },
  );

  /** The typed name. Reset to the start whenever the start changes. */
  protected readonly nameDraft = linkedSignal(() => this.nameStart()?.value ?? '');
  protected readonly nameError = signal<string | null>(null);

  protected readonly nameHint = computed(() => {
    const c = this.check();
    const start = this.nameStart();
    return c && start ? moveNameHint(c, start) : '';
  });

  protected setName(event: Event): void {
    this.nameDraft.set((event.target as HTMLInputElement).value);
    this.nameError.set(null);
  }

  protected setNote(event: Event): void {
    this.note.set((event.target as HTMLTextAreaElement).value);
  }

  protected readonly existingLine = computed(() => {
    const ex = this.existing();
    return ex && ex !== 'unknown' ? moveRequestProductsLine(ex) : '';
  });

  protected readonly frameConflictText = moveFrameConflictText();

  protected forward(): void {
    const step = this.step();
    if (step === 'check') this.goTo('outcome');
    else if (step === 'outcome' && this.canProceed()) this.goTo('confirm');
  }

  protected back(): void {
    const step = this.step();
    this.saveError.set(null);
    this.nameError.set(null);
    if (step === 'check') this.goTo('pick');
    else if (step === 'outcome') {
      this.refusal.set(null);
      this.frameConflict.set(false);
      this.existing.set(null);
      this.goTo('check');
    } else if (step === 'confirm') this.goTo('outcome');
  }

  /**
   * "Send request" (§4.9.8, §4.9.10). The server takes the reason from its own status
   * check, never from the body. A refusal re-renders step 3 from its body: a new read
   * (`INTEGRATION_MOVE_NOT_NEEDED`, a lane 5 stop), the request already open
   * (`INTEGRATION_MOVE_REQUEST_EXISTS`), or a fresh read after a lost race. Only a
   * failure with no answer at all is an error line.
   */
  protected async sendRequest(): Promise<void> {
    const c = this.check();
    const target = this.target();
    if (this.busy() || !c || !target || !moveIsRequest(c)) return;
    const from = c.status.from_product_id;
    const to = c.status.to_product_id;
    if (!from || !to) return;
    const note = this.trimmedNote();
    this.busy.set(true);
    this.saveError.set(null);
    try {
      const res = await this.api.createMoveRequest(target.id, {
        from_product_id: from,
        to_product_id: to,
        ...(note ? { note } : {}),
      });
      this.busy.set(false);
      this.requests.put(res.request);
      this.sent.set(res.request);
      this.goTo('sent');
    } catch (err) {
      this.busy.set(false);
      const existingId = existingRequestIdFromError(err);
      if (existingId !== null) {
        await this.showExisting(existingId);
        return;
      }
      const refused = moveCheckFromError(err);
      if (refused.check) {
        this.check.set(refused.check);
        this.refusal.set(moveRequestRefusalNotice(refused.code, refused.check));
        this.goTo('outcome');
        return;
      }
      if (refused.code === 'INTEGRATION_CHANGED_WHILE_SAVING') {
        try {
          const read = await this.api.moveCheck(target.id, {
            from_product_id: from,
            to_product_id: to,
          });
          this.check.set(read);
          this.refusal.set(moveRequestRefusalNotice(refused.code, read));
          this.goTo('outcome');
          return;
        } catch {
          // Fall through to the error line: the re-read itself failed.
        }
      }
      this.saveError.set(
        $localize`:@@vendor.move.request.failed:The request could not be sent. Check your connection and try again.`,
      );
    }
  }

  /** A second request: show the one already open, and let the page show it too. */
  private async showExisting(id: string): Promise<void> {
    let request = id ? this.requests.byId(id) : null;
    if (!request) {
      await this.requests.reload();
      request = id ? this.requests.byId(id) : null;
    }
    this.existing.set(request ?? 'unknown');
    this.refusal.set(null);
    this.goTo('outcome');
  }

  protected async confirm(): Promise<void> {
    const c = this.check();
    const target = this.target();
    if (this.busy() || !c || !target || (c.lane !== 1 && c.lane !== 2)) return;
    const from = c.status.from_product_id;
    const to = c.status.to_product_id;
    if (!from || !to) return;
    const start = this.nameStart();
    const draft = this.nameDraft();
    const problem = start ? moveNameProblem(draft, start) : null;
    this.nameError.set(problem);
    if (problem) {
      this.document.getElementById(this.ids.name)?.focus();
      return;
    }
    // Sent only when it differs from the current name (§4.9.15).
    const name = start ? moveNameToSend(draft, start) : undefined;
    this.busy.set(true);
    this.saveError.set(null);
    try {
      const res = await this.api.moveIntegration(target.id, {
        from_product_id: from,
        to_product_id: to,
        expected_lane: c.lane,
        ...(name !== undefined ? { name } : {}),
      });
      // The rows left on the product, read before the refresh lands.
      this.another.set(
        moveAnotherTargets(
          from,
          target.id,
          this.store.integrations(),
          this.store.ownedIntegrations(),
        ),
      );
      this.result.set(res);
      this.busy.set(false);
      this.goTo('done');
      // The write moved `updated_at`, so the list's freshness cursor moves too
      // (`STAGE_2_REALTIME_SPEC.md` §2.2). Refetch the same resource it watches.
      void this.store.revalidate(['integrations']);
    } catch (err) {
      this.busy.set(false);
      const refused = moveCheckFromError(err);
      if (refused.check) {
        this.check.set(refused.check);
        this.refusal.set(moveRefusalNotice(refused.code));
        this.goTo('outcome');
        return;
      }
      if (refused.code === 'INTEGRATION_MOVE_FRAME_CONFLICT') {
        this.frameConflict.set(true);
        this.refusal.set(null);
        this.goTo('outcome');
        return;
      }
      if (refused.code === 'FIELD_LOCKED_BY_AECI') {
        // AECi locked the name since the read. Re-read, so the name shows read-only.
        try {
          this.check.set(
            await this.api.moveCheck(target.id, { from_product_id: from, to_product_id: to }),
          );
        } catch {
          // The line below still says what happened.
        }
        this.saveError.set(moveNameLockedText());
        return;
      }
      if (refused.code === 'INTEGRATION_INVALID_VALUE') {
        this.nameError.set(
          $localize`:@@vendor.move.name.invalid:This name cannot be saved. Enter a name that is not empty and not too long.`,
        );
        this.document.getElementById(this.ids.name)?.focus();
        return;
      }
      this.saveError.set(
        $localize`:@@vendor.move.confirm.failed:It could not be moved. Check your connection and try again.`,
      );
    }
  }

  // ── The receipt ───────────────────────────────────────────────────────────

  protected readonly receiptLine = computed(() => {
    const r = this.result();
    if (!r) return '';
    const pair = pairLine(r.integration.products.a, r.integration.products.b);
    return $localize`:@@vendor.move.done.line:It now connects ${pair}:pair:.`;
  });

  private readonly fromProduct = computed<IntegrationMoveProduct | null>(() => {
    const c = this.check();
    return c ? moveSides(c).from : null;
  });

  protected readonly anotherHeading = computed(() => {
    const product = this.fromProduct()?.name ?? '';
    return $localize`:@@vendor.move.another:Move another from ${product}:product:`;
  });

  protected readonly anotherLede = computed(() => {
    const to = this.check()?.status.to_product?.name ?? '';
    return $localize`:@@vendor.move.another.lede:Each opens these steps again with ${to}:to: picked.`;
  });

  protected anotherAria(t: MoveTarget): string {
    const title = t.title;
    const to = this.check()?.status.to_product?.name ?? '';
    return $localize`:@@vendor.move.another.aria:Move ${title}:title: to ${to}:to:`;
  }

  /** "Move another": the same dialog, on that row, with the same side and product. */
  protected startAnother(t: MoveTarget): void {
    const from = this.fromProduct();
    const to = this.check()?.status.to_product;
    this.start(t, from && to ? { fromProductId: from.id, toProduct: to } : null);
    this.announceStep();
    this.focusStep();
  }

  protected readonly portalPath = computed(() => {
    const r = this.result();
    if (!r) return '/';
    const c = this.check();
    const slug = movedContextSlug({
      routed: this.routedProduct(),
      products: r.integration.products,
      connectorId: c?.status.connector?.id ?? null,
      mine: this.mine(),
    });
    const base = this.router.url.split(/[?#]/)[0] ?? '';
    return base.replace(
      /\/products\/[^/]+\/integrations\/[^/]+$/,
      `/products/${slug}/integrations/${r.integration.id}`,
    );
  });

  /** A link out of the receipt: the page under it changes, so close first. */
  protected leave(): void {
    this.dialog()?.close();
  }

  // ── Shared ────────────────────────────────────────────────────────────────

  protected readonly description = computed(() => {
    const title = this.target()?.title ?? '';
    if (this.step() === 'done') {
      return $localize`:@@vendor.move.description.done:${title}:title: is on its new product.`;
    }
    if (this.step() === 'sent') {
      return $localize`:@@vendor.move.description.sent:Your request about ${title}:title: is with AEC Integrations.`;
    }
    if (this.mode() === 'report') {
      return $localize`:@@vendor.move.description.report:Tell AEC Integrations which product ${title}:title: belongs on. You see what we found before anything is sent.`;
    }
    return $localize`:@@vendor.move.description:Move ${title}:title: to another product. You see what changes before anything moves.`;
  });

  protected readonly stepNumber = computed(() => {
    const i = MOVE_COUNTED_STEPS.indexOf(this.step());
    return i < 0 ? null : i + 1;
  });

  protected readonly stepName = computed(() => moveStepName(this.step()));

  protected say(text: string): void {
    // Re-announce an identical sentence by toggling a trailing space.
    this.live.set(this.live() === text ? `${text} ` : text);
  }

  private goTo(step: MoveStep): void {
    this.step.set(step);
    this.announceStep();
    this.focusStep();
  }

  private announceStep(): void {
    const n = this.stepNumber();
    const name = moveStepName(this.step());
    const total = this.stepCount;
    this.say(
      n === null
        ? name
        : $localize`:@@vendor.move.live.step:Step ${n}:n: of ${total}:total:: ${name}:name:`,
    );
  }

  private focusStep(): void {
    afterNextRender(() => this.stepHeading()?.nativeElement.focus(), { injector: this.injector });
  }

  protected goToRestore(): void {
    this.restoreAfterClose = true;
    this.dialog()?.close();
  }

  protected onClosed(): void {
    const r = this.result();
    if (r) {
      const pair = pairLine(r.integration.products.a, r.integration.products.b);
      this.announcer.announce(
        $localize`:@@vendor.move.live.moved:Integration moved. It now connects ${pair}:pair:.`,
      );
    } else if (this.sent()) {
      this.announcer.announce(
        $localize`:@@vendor.move.live.requested:Request sent to AEC Integrations. It shows in Settings while it is open.`,
      );
    }
    if (this.restoreAfterClose) {
      this.restoreAfterClose = false;
      afterNextRender(
        () =>
          this.document
            .querySelector<HTMLElement>('[data-testid="restore"], [data-testid="owned-restore"]')
            ?.focus(),
        { injector: this.injector },
      );
    }
    this.loadSeq++;
    this.target.set(null);
    this.result.set(null);
    this.sent.set(null);
    this.live.set('');
    this.closed.emit();
  }

  /** The step heading. The unlayered `h3` rule sets its type (`DESIGN.md` §3). */
  protected readonly headingClass = 'text-(--text-primary) focus:outline-none';
  protected readonly listHeadingClass =
    'text-xs font-semibold tracking-[0.01em] text-(--text-secondary)';
  protected readonly choiceCard = CHOICE_CARD_CLASS;
  protected readonly choiceInput = CHOICE_INPUT_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly inTextLink = IN_TEXT_LINK;
  /** A step 2 finding that stops the move: the refusal note's warm tone. */
  protected readonly blockingRow = 'bg-(--accent-warm) px-3';
}
