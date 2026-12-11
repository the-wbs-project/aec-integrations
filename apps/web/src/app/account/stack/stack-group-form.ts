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
  StackGroupLabelSchema,
  sameStackGroupLabel,
  type StackGroup,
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
 * - It checks the name before it asks the API: 1 to 40 characters, and not a name the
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
            [attr.maxlength]="labelMax"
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

  protected readonly labelMax = STACK_GROUP_LABEL_MAX;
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
    this.draft.set((event.target as HTMLInputElement).value);
    this.localError.set('');
    this.shownServerError.set('');
  }

  protected submit(): void {
    const parsed = StackGroupLabelSchema.safeParse(this.draft());
    if (!parsed.success) {
      this.localError.set(
        $localize`:@@myStack.group.labelError:Enter a group name of 1 to ${STACK_GROUP_LABEL_MAX}:MAX: characters.`,
      );
      this.focus();
      return;
    }
    const taken = this.groups().find(
      (g) => g.id !== this.groupId() && sameStackGroupLabel(g.label, parsed.data),
    );
    if (taken) {
      this.localError.set(
        $localize`:@@myStack.group.duplicate:You already have a group called ${taken.label}:LABEL:.`,
      );
      this.focus();
      return;
    }
    this.localError.set('');
    this.save.emit(parsed.data);
  }
}
