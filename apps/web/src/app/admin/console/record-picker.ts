import { Combobox, ComboboxPopup, ComboboxWidget } from '@angular/aria/combobox';
import { Listbox, Option } from '@angular/aria/listbox';
import { OverlayModule } from '@angular/cdk/overlay';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import { AecButton } from '../../shared/button/button';
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AecIcon } from '../../shared/icon/icon';
import { listboxEntry } from '../../shared/listbox-entry/listbox-entry';
import { isReplayedEvent } from '../../core/event-replay';
import { AdminUsersApi } from '../users/admin-users-api';
import { AdminVendorsApi } from '../vendors/admin-vendors-api';

/** One record the picker offers or holds: its id, its name, and a second line. */
export interface AdminRecordOption {
  readonly id: string;
  readonly name: string;
  /** The slug of a vendor, the email or role of an account. */
  readonly detail: string | null;
}

/** Which admin list the picker searches. */
export type AdminRecordKind = 'vendor' | 'account';

/** Type-ahead pause before a search goes out, in ms. As `ProductCombobox`. */
export const RECORD_PICKER_DEBOUNCE_MS = 250;
/** Shortest query that searches. */
export const RECORD_PICKER_MIN_CHARS = 2;
/** Rows one search offers. Enough to pick from, few enough to scan. */
const RECORD_PICKER_PAGE = 10;

type Phase = 'idle' | 'short' | 'loading' | 'done' | 'error';

/**
 * `aec-admin-record-picker`: choose one vendor or one account by typing its name, in an
 * admin form that records an id (AECI-1951). It replaced the pasted-id inputs of the
 * litigation-hold form (`/admin/legal`) and the copyright log (`/admin/dmca`), where a
 * wrong paste put a legal record on the wrong company.
 *
 * ── THE FIELD ───────────────────────────────────────────────────────────────
 * It owns the whole field: the label, the box, the hint and the error, so the three
 * forms that use it read alike. Empty, it is a type-ahead. Chosen, it shows the record's
 * name and second line with a Change button, which empties it and puts focus back in
 * the box. `value` is two-way: the host reads the id from it, and sets it to show the
 * record a saved row already names. `clearable` adds a Remove button for an optional
 * field.
 *
 * ── THE COMBOBOX ────────────────────────────────────────────────────────────
 * The `ProductCombobox` pattern (`shared/product-combobox/`), over the admin lists
 * that already search: `GET /api/admin/vendors?search=` (name or slug) and
 * `POST /api/admin/users/search` (AECI-2423) (display name, or an exact email address). No new
 * endpoint. Debounced, two letters minimum, and a sequence counter drops a stale
 * answer. An editable Angular Aria combobox over an Aria listbox (ADR 0010). No row is
 * active until the first arrow key (AECI-1860), so Enter never picks a row nobody
 * heard. The result count goes to the host's one polite region through `announce`.
 * Escape with the list open closes the list and marks the key handled, so a form that
 * closes on Escape (the hold form) stays open.
 */
@Component({
  selector: 'aec-admin-record-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AecButton,
    AecIcon,
    Combobox,
    ComboboxPopup,
    ComboboxWidget,
    Listbox,
    Option,
    OverlayModule,
  ],
  host: { class: 'block' },
  template: `
    @if (value(); as chosen) {
      <p [class]="labelClass" [id]="inputId() + '-label'">{{ label() }}</p>
      @if (hint(); as text) {
        <p [id]="inputId() + '-hint'" [class]="hintClass">{{ text }}</p>
      }
      <div
        class="mt-2 flex max-w-md items-center gap-3 rounded-control border border-(--border-default) bg-(--surface-base) px-3 py-2"
        role="group"
        [attr.aria-labelledby]="inputId() + '-label'"
        data-record-picker-chosen
      >
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="truncate text-t-14 font-semibold text-(--text-primary)">{{
            chosen.name
          }}</span>
          @if (chosen.detail) {
            <span class="truncate text-t-13 text-(--text-secondary)">{{ chosen.detail }}</span>
          }
        </span>
        <button
          aecButton
          variant="secondary"
          compact
          type="button"
          [disabled]="disabled()"
          (click)="change()"
          [attr.aria-label]="changeLabel(chosen.name)"
          data-record-picker-change
          i18n="@@admin.recordPicker.change"
        >
          Change
        </button>
        @if (clearable()) {
          <button
            aecButton
            variant="ghost"
            compact
            type="button"
            [disabled]="disabled()"
            (click)="remove()"
            [attr.aria-label]="removeLabel(chosen.name)"
            data-record-picker-remove
            i18n="@@admin.recordPicker.remove"
          >
            Remove
          </button>
        }
      </div>
    } @else {
      <label [for]="inputId()" [class]="labelClass">{{ label() }}</label>
      <!-- The hint sits between the label and the box, as every admin form field does. -->
      @if (hint(); as text) {
        <p [id]="inputId() + '-hint'" [class]="hintClass">{{ text }}</p>
      }
      <div class="relative mt-2 w-full max-w-md" #origin>
        <span
          class="pointer-events-none absolute start-3 top-1/2 flex -translate-y-1/2 text-(--text-secondary)"
        >
          <aec-icon name="search" decorative [size]="4" />
        </span>
        <input
          ngCombobox
          #cb="ngCombobox"
          #field
          [id]="inputId()"
          type="text"
          autocomplete="off"
          spellcheck="false"
          [disabled]="disabled()"
          [(value)]="query"
          [(expanded)]="expanded"
          (input)="onInput($event)"
          (focusin)="focused.set(true)"
          (focusout)="focused.set(false)"
          (keydown.enter)="onEnterKey($event)"
          (keydown.escape)="onEscape($event)"
          (keydown.arrowdown)="dismissed.set(false)"
          [placeholder]="placeholder()"
          [attr.aria-describedby]="describedBy()"
          [attr.aria-invalid]="error() ? 'true' : null"
          [attr.aria-required]="required() ? 'true' : null"
          [attr.aria-busy]="phase() === 'loading' ? 'true' : null"
          [class]="inputClass()"
          data-record-picker-input
        />
        @if (phase() === 'loading') {
          <span class="absolute end-3 top-1/2 flex -translate-y-1/2">
            <aec-icon
              name="spinner"
              decorative
              [size]="4"
              class="text-(--text-secondary) motion-safe:animate-spin"
            />
          </span>
        }

        <ng-template
          [cdkConnectedOverlay]="{ origin, usePopover: 'inline', matchWidth: true }"
          [cdkConnectedOverlayOpen]="popupOpen()"
        >
          <div
            class="aec-popover mt-1 w-full min-w-[16rem] overflow-hidden"
            data-record-picker-popup
          >
            <ng-template ngComboboxPopup [combobox]="cb" popupType="listbox">
              @if (hasList()) {
                <ul
                  ngComboboxWidget
                  ngListbox
                  #listbox="ngListbox"
                  [(value)]="selection"
                  (valueChange)="onSelect($event)"
                  [activeDescendant]="navigated() ? listbox.activeDescendant() : undefined"
                  [attr.data-navigated]="navigated()"
                  focusMode="activedescendant"
                  selectionMode="explicit"
                  [attr.aria-label]="listLabel()"
                  class="group m-0 flex max-h-[min(20rem,50vh)] list-none flex-col gap-1 overflow-y-auto p-2"
                >
                  @for (r of results(); track r.id) {
                    <li
                      ngOption
                      [value]="r"
                      [label]="r.name"
                      class="flex cursor-pointer flex-col rounded-mark px-2 py-2 group-data-[navigated=true]:data-[active=true]:bg-(--surface-sunken)"
                      data-record-option
                    >
                      <span class="truncate text-sm font-semibold text-(--text-primary)">{{
                        r.name
                      }}</span>
                      @if (r.detail) {
                        <span class="truncate text-xs text-(--text-secondary)">{{ r.detail }}</span>
                      }
                    </li>
                  }
                </ul>
              }
            </ng-template>
            @if (!hasList()) {
              <p class="m-0 px-3 py-2 text-sm text-(--text-secondary)" data-record-picker-state>
                {{ stateMessage() }}
              </p>
            }
          </div>
        </ng-template>
      </div>
    }
    @if (error(); as text) {
      <p [id]="inputId() + '-error'" [class]="errorClass" data-record-picker-error>{{ text }}</p>
    }
  `,
})
export class AdminRecordPicker {
  private readonly vendorsApi = inject(AdminVendorsApi);
  private readonly usersApi = inject(AdminUsersApi);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);

  /** The input's id. The label, hint and error ids derive from it. */
  readonly inputId = input.required<string>();
  readonly kind = input.required<AdminRecordKind>();
  readonly label = input.required<string>();
  readonly hint = input<string | null>(null);
  /** The host's refusal for this field, or null. Paints the box and sets `aria-invalid`. */
  readonly error = input<string | null>(null);
  readonly required = input(false);
  readonly disabled = input(false);
  /** Adds Remove beside Change, for an optional field. */
  readonly clearable = input(false);
  /** The chosen record, two-way. */
  readonly value = model<AdminRecordOption | null>(null);
  /** Text for the host's single polite region: the result count, or the failure. */
  readonly announce = output<string>();

  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  private readonly comboboxDirective = viewChild(Combobox);
  private readonly popupListbox = viewChild<Listbox<AdminRecordOption>>(Listbox);

  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = `mt-1 ${FIELD_HINT_CLASS}`;
  protected readonly errorClass = `mt-1 ${FIELD_ERROR_CLASS}`;

  protected readonly query = signal('');
  protected readonly expanded = signal(false);
  protected readonly selection = signal<AdminRecordOption[]>([]);
  protected readonly phase = signal<Phase>('idle');
  protected readonly results = signal<readonly AdminRecordOption[]>([]);
  private readonly settledQuery = signal('');
  protected readonly focused = signal(false);
  protected readonly dismissed = signal(false);
  protected readonly hasList = computed(() => this.results().length > 0);

  protected readonly navigated = listboxEntry({
    listbox: this.popupListbox,
    count: () => this.results().length,
    resetOn: () => [this.results(), this.expanded()],
  });

  protected readonly popupOpen = computed(() =>
    this.hasList()
      ? this.expanded()
      : this.focused() && !this.dismissed() && this.phase() !== 'idle',
  );

  protected readonly describedBy = computed(() => {
    const id = this.inputId();
    return (
      [this.hint() ? `${id}-hint` : null, this.error() ? `${id}-error` : null]
        .filter(Boolean)
        .join(' ') || null
    );
  });

  protected readonly placeholder = computed(() =>
    this.kind() === 'vendor'
      ? $localize`:@@admin.recordPicker.placeholder.vendor:Type a company name`
      : $localize`:@@admin.recordPicker.placeholder.account:Type a name or the full email address`,
  );

  protected readonly listLabel = computed(() =>
    this.kind() === 'vendor'
      ? $localize`:@@admin.recordPicker.list.vendor:Matching vendors`
      : $localize`:@@admin.recordPicker.list.account:Matching accounts`,
  );

  protected readonly stateMessage = computed(() => {
    switch (this.phase()) {
      case 'short':
        return $localize`:@@admin.recordPicker.short:Type at least two letters.`;
      case 'loading':
        return $localize`:@@admin.recordPicker.loading:Searching…`;
      case 'error':
        return $localize`:@@admin.recordPicker.failed:The search did not work. Try again.`;
      default: {
        const query = this.settledQuery();
        return this.kind() === 'vendor'
          ? $localize`:@@admin.recordPicker.none.vendor:No vendor matches “${query}:QUERY:”.`
          : $localize`:@@admin.recordPicker.none.account:No account matches “${query}:QUERY:”. Try the full email address.`;
      }
    }
  });

  protected readonly inputClass = computed(() => {
    const border = this.error()
      ? 'border [border-color:var(--status-error)]'
      : 'border border-(--border-default)';
    return (
      `w-full rounded-control ${border} bg-(--surface-base) py-2 ps-9 pe-9 text-sm` +
      ' text-(--text-primary) placeholder:text-(--text-secondary)' +
      ' focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)' +
      ' aria-disabled:cursor-not-allowed aria-disabled:bg-(--surface-sunken)'
    );
  });

  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  constructor() {
    // Aria expands on every keystroke. With no rows to point at, an expanded combobox
    // would announce a popup that is not there (axe aria-required-attr).
    effect(() => {
      if (this.expanded() && !this.hasList()) untracked(() => this.setExpanded(false));
    });
    this.destroyRef.onDestroy(() => {
      this.cancelPending();
      this.seq++;
    });
  }

  /** Move focus into the field: the box when empty, else its Change button. */
  focus(): void {
    afterNextRender(
      () => {
        const root = this.host.nativeElement;
        (
          this.field()?.nativeElement ??
          root.querySelector<HTMLElement>('[data-record-picker-change]')
        )?.focus();
      },
      { injector: this.injector },
    );
  }

  protected changeLabel(name: string): string {
    return $localize`:@@admin.recordPicker.changeLabel:Change ${name}:NAME:`;
  }

  protected removeLabel(name: string): string {
    return $localize`:@@admin.recordPicker.removeLabel:Remove ${name}:NAME:`;
  }

  /** Change: empty the field and put focus back in the box. */
  protected change(): void {
    this.reset();
    this.value.set(null);
    this.focus();
  }

  /** Remove: the optional field is empty again. Focus goes to the box. */
  protected remove(): void {
    this.change();
  }

  protected onEnterKey(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
  }

  /** Escape with the list or a state line showing closes it, and the key stops here,
   *  so a form that closes on Escape stays open. Escape on a closed box passes up. */
  protected onEscape(event: Event): void {
    if (this.popupOpen()) {
      if (!isReplayedEvent(event)) event.preventDefault();
      this.dismissed.set(true);
      this.setExpanded(false);
    }
  }

  protected onInput(event: Event): void {
    this.navigated.set(false);
    this.dismissed.set(false);
    this.schedule((event.target as HTMLInputElement).value);
  }

  protected onSelect(values: AdminRecordOption[]): void {
    const chosen = values.at(-1);
    if (!chosen) return; // the reset below re-enters here with []
    this.reset();
    this.value.set(chosen);
    this.focus();
  }

  private reset(): void {
    this.cancelPending();
    this.seq++;
    this.selection.set([]);
    this.query.set('');
    this.results.set([]);
    this.phase.set('idle');
    this.expanded.set(false);
  }

  private schedule(raw: string): void {
    this.cancelPending();
    this.seq++;
    const query = raw.trim();
    if (query.length < RECORD_PICKER_MIN_CHARS) {
      this.results.set([]);
      this.phase.set(query.length === 0 ? 'idle' : 'short');
      if (query.length === 0) this.setExpanded(false);
      return;
    }
    this.phase.set('loading');
    this.timer = setTimeout(() => void this.run(query), RECORD_PICKER_DEBOUNCE_MS);
  }

  private async run(query: string): Promise<void> {
    this.timer = null;
    const mine = this.seq;
    try {
      const rows = await this.search(query);
      if (mine !== this.seq) return;
      this.results.set(rows);
      this.settledQuery.set(query);
      this.phase.set('done');
      if (this.hasList() && this.focused() && !this.dismissed()) this.setExpanded(true);
      this.announce.emit(this.countAnnouncement(rows.length));
    } catch {
      if (mine !== this.seq) return;
      this.results.set([]);
      this.phase.set('error');
      this.announce.emit(
        $localize`:@@admin.recordPicker.failedLive:The search did not work. Try again.`,
      );
    }
  }

  /** The admin list that already searches, by kind, A to Z, one short page. */
  private async search(query: string): Promise<readonly AdminRecordOption[]> {
    if (this.kind() === 'vendor') {
      const page = await this.vendorsApi.listVendors({
        search: query,
        sort: 'name',
        perPage: RECORD_PICKER_PAGE,
      });
      return page.data.map((v) => ({ id: v.id, name: v.company_name, detail: v.slug }));
    }
    const page = await this.usersApi.listUsers({
      search: query,
      sort: 'name',
      perPage: RECORD_PICKER_PAGE,
    });
    return page.data.map((u) => ({
      id: u.id,
      name:
        u.display_name?.trim() || $localize`:@@admin.recordPicker.unnamedAccount:Unnamed account`,
      detail: u.auth?.email ?? u.seat?.company_name ?? null,
    }));
  }

  private countAnnouncement(count: number): string {
    if (count === 0) return $localize`:@@admin.recordPicker.live.none:No matches.`;
    if (count === 1) return $localize`:@@admin.recordPicker.live.one:1 match found.`;
    return $localize`:@@admin.recordPicker.live.many:${count}:COUNT: matches found.`;
  }

  private setExpanded(value: boolean): void {
    this.comboboxDirective()?.expanded.set(value);
    this.expanded.set(value);
  }

  private cancelPending(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
