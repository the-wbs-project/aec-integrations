import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  computed,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';

import {
  STACK_GROUP_LABEL_MAX,
  normalizeStackGroupLabel,
  sameStackGroupLabel,
  stackGroupLabelLength,
  stackGroupLabelProblem,
  type StackGroup,
  type StackGroupLabelProblem,
} from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import {
  FIELD_ERROR_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AecFormSubmit } from '../../shared/form-field/form-submit';

/**
 * The inline group-name form on `/account/stack` (AECI-2507, `docs/MY_STACK_SPEC.md` §5
 * and §6, mock-up 3f). "New group" in the list header opens it under the header, and
 * "Rename" in a group's menu opens it in place of that group's header.
 *
 * - The placeholder is "Preconstruction", a neutral example (§5).
 * - It checks the name before it asks the API, by the API's own rule
 *   (`stackGroupLabelProblem`, AECI-2551): trimmed and in NFC, 1 to 40 characters
 *   counted in code points, at least one visible character, no control character. It
 *   sets no `maxlength`, which counts UTF-16 units and cut an emoji name mid-character.
 *   A name over 40 says so as the reader types, and is never cut. And not a name the
 *   reader already uses, ignoring case (`sameStackGroupLabel`). A duplicate says "You
 *   already have a group called Field tools.", with the group's own spelling. The API
 *   checks too (`409 STACK_GROUP_DUPLICATE`), and the page passes that back as
 *   {@link serverError}.
 * - The input takes focus when the form opens. Escape and "Cancel" close it.
 * - A failing name sets `aria-invalid` and puts the message in `aria-describedby`
 *   (`DESIGN.md` "Inputs / Fields"), and the input keeps focus.
 */
@Component({
  selector: 'aec-stack-group-form',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecButton, AecFormSubmit],
  host: { class: 'block' },
  template: `
    <form
      method="dialog"
      novalidate
      class="rounded-panel bg-(--surface-sunken) p-4"
      (aecSubmit)="submit()"
      [attr.data-testid]="testId()"
    >
      <label [for]="inputId()" [class]="labelClass" i18n="@@myStack.group.nameLabel"
        >Group name</label
      >
      <div
        class="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
      >
        <div class="max-sm:col-span-2">
          <input
            #field
            [id]="inputId()"
            type="text"
            autocomplete="off"
            i18n-placeholder="@@myStack.group.placeholder"
            placeholder="Preconstruction"
            [value]="draft()"
            (input)="onInput($event)"
            (keydown.escape)="cancelled.emit()"
            [attr.aria-invalid]="error() ? 'true' : null"
            [attr.aria-describedby]="error() ? errorId() : null"
            [class]="inputClass"
            data-testid="stack-group-name"
          />
          @if (error(); as message) {
            <p
              [id]="errorId()"
              [class]="errorClass"
              class="mt-1.5 text-t-13"
              data-testid="stack-group-error"
            >
              {{ message }}
            </p>
          }
        </div>
        <button aecButton type="submit" class="max-sm:w-full" [disabled]="busy()">
          @if (mode() === 'create') {
            <ng-container i18n="@@myStack.group.add">Add group</ng-container>
          } @else {
            <ng-container i18n="@@myStack.group.renameSave">Save</ng-container>
          }
        </button>
        <button
          aecButton
          variant="ghost"
          type="button"
          (click)="cancelled.emit()"
          i18n="@@myStack.group.cancel"
        >
          Cancel
        </button>
      </div>
    </form>
  `,
})
export class StackGroupForm {
  /** `create` reads "Add group", `rename` reads "Save". */
  readonly mode = input<'create' | 'rename'>('create');
  readonly inputId = input.required<string>();
  /** The name the input starts with: the group's own label on a rename. */
  readonly initial = input('');
  /** Every saved group. A rename leaves its own group out of the duplicate check. */
  readonly groups = input.required<readonly StackGroup[]>();
  /** The group being renamed, or `null` on a create. */
  readonly groupId = input<string | null>(null);
  /** An answer from the API to show under the input, such as the duplicate refusal. */
  readonly serverError = input('');
  readonly busy = input(false);
  readonly testId = input('stack-group-form');

  /** A valid, trimmed name that no other group uses. */
  readonly save = output<string>();
  readonly cancelled = output<void>();

  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;

  protected readonly draft = linkedSignal(() => this.initial());
  private readonly localError = signal('');
  /** The API's answer, until the reader edits the name. */
  private readonly shownServerError = linkedSignal(() => this.serverError());
  protected readonly error = computed(() => this.localError() || this.shownServerError());
  protected readonly errorId = computed(() => `${this.inputId()}-error`);

  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');

  constructor() {
    afterNextRender(() => {
      const el = this.field().nativeElement;
      el.focus();
      el.select();
    });
  }

  /** Put focus back in the input, after the API refused the name. */
  focus(): void {
    this.field().nativeElement.focus();
  }

  protected onInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.draft.set(value);
    this.shownServerError.set('');
    // Too long says so at once, counted as the API counts (AECI-2551). Other problems
    // wait for the save, so an empty box is not an error while the reader types.
    this.localError.set(
      stackGroupLabelProblem(value) === 'too_long' ? labelProblemText('too_long', value) : '',
    );
  }

  protected submit(): void {
    const problem = stackGroupLabelProblem(this.draft());
    if (problem !== null) {
      this.localError.set(labelProblemText(problem, this.draft()));
      this.focus();
      return;
    }
    const label = normalizeStackGroupLabel(this.draft());
    const taken = this.groups().find(
      (g) => g.id !== this.groupId() && sameStackGroupLabel(g.label, label),
    );
    if (taken) {
      this.localError.set(
        $localize`:@@myStack.group.duplicate:You already have a group called ${taken.label}:LABEL:.`,
      );
      this.focus();
      return;
    }
    this.localError.set('');
    this.save.emit(label);
  }
}

/** The message for each way a name can fail, the API's rule (AECI-2551). */
function labelProblemText(problem: StackGroupLabelProblem, raw: string): string {
  switch (problem) {
    case 'too_long': {
      const count = stackGroupLabelLength(raw);
      return $localize`:@@myStack.group.labelTooLong:Group names can be up to ${STACK_GROUP_LABEL_MAX}:MAX: characters. This one has ${count}:COUNT:.`;
    }
    case 'invisible':
      return $localize`:@@myStack.group.labelInvisible:Enter a group name with at least one letter, number or symbol.`;
    case 'control':
      return $localize`:@@myStack.group.labelControl:Remove the tab or line break from the group name.`;
    default:
      return $localize`:@@myStack.group.labelEmpty:Enter a group name.`;
  }
}
