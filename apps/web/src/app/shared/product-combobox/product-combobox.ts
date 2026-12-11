import { DOCUMENT } from '@angular/common';
import { Combobox, ComboboxPopup, ComboboxWidget } from '@angular/aria/combobox';
import { Listbox, Option } from '@angular/aria/listbox';
import { OverlayModule } from '@angular/cdk/overlay';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { ProductListItem } from '@aeci/shared';

import { listboxEntry } from '../listbox-entry/listbox-entry';
import { LogoOrInitial } from '../logo-or-initial/logo-or-initial';
import { AecIcon } from '../icon/icon';
import { isReplayedEvent } from '../../core/event-replay';

/**
 * One row the picker can offer. `GET /api/products` returns the full
 * `ProductListItem`; the logo and vendor are optional so a caller (or a test)
 * holding a leaner row still renders, falling back to the initial and no vendor
 * line.
 */
export type ProductComboboxItem = Pick<ProductListItem, 'id' | 'name' | 'slug'> &
  Partial<Pick<ProductListItem, 'logo_url' | 'vendor'>>;

/** The caller's search. It should ask the server for `sort=name`, so the rows
 *  arrive A to Z, or `sort=name_prefix` for names that start with the text first
 *  (the My stack add box, AECI-2501). The picker keeps the order it is given. */
export type ProductComboboxSearch = (
  query: string,
) => Promise<{ readonly data: readonly ProductComboboxItem[] }>;

/** Type-ahead pause before a search goes out, in ms. */
export const PRODUCT_COMBOBOX_DEBOUNCE_MS = 250;
/** Shortest query that searches. One letter matches most of the catalogue. */
export const PRODUCT_COMBOBOX_MIN_CHARS = 2;

type Phase = 'idle' | 'short' | 'loading' | 'done' | 'error';

/**
 * `aec-product-combobox`: pick one published product by typing its name
 * (AECI-1244). It replaced three "text box + Search button + result list"
 * pickers: the admin connector mapping edit, the vendor "Add an integration"
 * counterpart, and the vendor catalogue mapping form.
 *
 * ── BEHAVIOUR ───────────────────────────────────────────────────────────────
 * Searches as the user types, after a {@link PRODUCT_COMBOBOX_DEBOUNCE_MS} pause
 * and once the query has {@link PRODUCT_COMBOBOX_MIN_CHARS} letters. A sequence
 * counter drops any response that is not for the latest query, so a slow early
 * search cannot overwrite a fast later one. Rows show the logo or initial, the
 * name and the vendor. The popup says when it is searching, when nothing
 * matched, and when the search failed.
 *
 * ── ACCESSIBILITY ───────────────────────────────────────────────────────────
 * An editable Angular Aria combobox over an Aria listbox (ADR 0010), wired the
 * way `search/search-autocomplete.ts` and `shared/aec-select/aec-select.ts` are:
 * Aria supplies the roles, `aria-activedescendant` and the keyboard model
 * (arrows, Home/End, Enter selects, Escape closes, Tab leaves). No row is
 * active until the first Down or Up (AECI-1860, `listboxEntry`): Down enters
 * at the first row, Up at the last, and Enter before that picks nothing, so a
 * product the user never heard is never chosen. Aria's popup
 * renders in-flow, so an outer `cdkConnectedOverlay` (`usePopover: 'inline'`)
 * supplies the floating layer. The listbox renders only when there are rows,
 * so an empty `role="listbox"` never reaches the DOM. Enter never submits the
 * surrounding form.
 *
 * ── HOST-OWNED CHROME ───────────────────────────────────────────────────────
 * The caller owns the `<label for>`, the hint, the error text and what a chosen
 * product looks like. The result count goes out through {@link announce}, never
 * a live region of its own: the admin console and the vendor portal each keep
 * exactly one polite region, and two regions on a page race. A host that offers a
 * way out of a miss ("Can't find it?") listens to {@link queryChange} and
 * {@link noMatch} and renders it below the input, never inside the popup: focus
 * stays in the input while the popup is open, so a button there is unreachable by
 * keyboard (AECI-1377).
 */
@Component({
  selector: 'aec-product-combobox',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AecIcon,
    Combobox,
    ComboboxPopup,
    ComboboxWidget,
    Listbox,
    Option,
    OverlayModule,
    LogoOrInitial,
  ],
  host: { class: 'block' },
  template: `
    <div class="relative w-full" #origin>
      <span [class]="iconClass()">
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
        (keydown.escape)="dismissed.set(true)"
        (keydown.arrowdown)="dismissed.set(false)"
        [placeholder]="placeholderText()"
        [attr.aria-describedby]="describedBy()"
        [attr.aria-invalid]="invalid() ? 'true' : null"
        [attr.aria-busy]="phase() === 'loading' ? 'true' : null"
        [class]="inputClass()"
        data-product-combobox-input
      />
      <span class="absolute end-2 top-1/2 flex -translate-y-1/2 items-center gap-1">
        @if (phase() === 'loading') {
          <svg
            class="h-4 w-4 text-(--text-secondary) motion-safe:animate-spin"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            aria-hidden="true"
            data-product-combobox-spinner
          >
            <path d="M21 12a9 9 0 1 1-6.2-8.6" />
          </svg>
        }
        @if (query() !== '' && !disabled()) {
          <button
            type="button"
            tabindex="-1"
            class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-(--text-secondary) hover:bg-(--surface-sunken) hover:text-(--text-primary)"
            [attr.aria-label]="clearLabel"
            (click)="clear()"
            data-product-combobox-clear
          >
            <aec-icon name="x" decorative [size]="4" />
          </button>
        }
      </span>

      <!--
        Aria's ComboboxPopup renders in-flow, so the outer cdkConnectedOverlay
        (usePopover inline, the browser top layer) is the floating layer and the
        edge flip, per ADR 0010. The same wiring as aec-select. With no rows the
        combobox stays collapsed and the panel holds one line of state text, so
        an expanded combobox never points at a missing listbox.
      -->
      <ng-template
        [cdkConnectedOverlay]="{ origin, usePopover: 'inline', matchWidth: true }"
        [cdkConnectedOverlayOpen]="popupOpen()"
      >
        <div
          class="aec-popover mt-1 w-full min-w-[16rem] overflow-hidden"
          data-product-combobox-popup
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
                @for (p of visible(); track p.id) {
                  @let isSaved = savedSet().has(p.id);
                  <li
                    ngOption
                    [value]="p"
                    [label]="isSaved ? p.name + ', ' + savedLabel() : p.name"
                    [disabled]="isSaved"
                    [class]="optionClass()"
                    data-product-option
                    [attr.data-saved]="isSaved ? 'true' : null"
                    [attr.data-product-id]="p.id"
                  >
                    <aec-logo-or-initial
                      [claimStatus]="'server-filtered'"
                      [src]="p.logo_url ?? null"
                      [name]="p.name"
                      size="sm"
                    />
                    <span class="flex min-w-0 flex-1 flex-col">
                      <span [class]="isSaved ? nameSavedClass() : nameClass()">
                        @if (highlight() && matchParts(p.name); as parts) {
                          {{ parts[0]
                          }}<mark
                            class="bg-transparent text-inherit underline decoration-(--accent-secondary) decoration-2 underline-offset-3"
                            >{{ parts[1] }}</mark
                          >{{ parts[2] }}
                        } @else {
                          {{ p.name }}
                        }
                      </span>
                      @if (p.vendor; as vendor) {
                        <span [class]="vendorClass()">{{ vendor.name }}</span>
                      }
                    </span>
                    @if (isSaved) {
                      <span
                        class="inline-flex shrink-0 items-center gap-1 text-t-13 text-(--text-secondary)"
                        aria-hidden="true"
                        data-product-option-saved
                      >
                        <aec-icon name="check" decorative [size]="3.5" />{{ savedLabel() }}
                      </span>
                    }
                  </li>
                }
              </ul>
            }
          </ng-template>
          @if (!hasList()) {
            <p class="m-0 px-3 py-2 text-sm text-(--text-secondary)" data-product-combobox-state>
              {{ stateMessage() }}
            </p>
          }
        </div>
      </ng-template>
    </div>
  `,
})
export class ProductCombobox {
  /** The input's id, for the caller's `<label for>`. */
  readonly inputId = input.required<string>();
  /** Runs one search. See {@link ProductComboboxSearch}. */
  readonly search = input.required<ProductComboboxSearch>();
  /** Product ids never offered, such as the vendor's own product. */
  readonly exclude = input<readonly string[]>([]);
  /** The caller's hint and error ids, space-separated. */
  readonly describedBy = input<string | null>(null);
  /** Paints the error border and sets `aria-invalid`. */
  readonly invalid = input(false);
  readonly disabled = input(false);
  /** Overrides the default placeholder. The label is still the caller's. */
  readonly placeholder = input<string | null>(null);
  /** The listbox's accessible name. */
  readonly listLabel = input($localize`:@@productCombobox.list:Matching products`);
  /**
   * Product ids offered but not choosable (AECI-2507, the My stack add box). Each shows
   * with {@link savedLabel} as a disabled option, so the reader sees why it cannot be
   * added. Unlike {@link exclude}, the row stays in the list. Unset, no row is marked.
   */
  readonly saved = input<readonly string[]>([]);
  /** The words beside a {@link saved} row, also read with its name. */
  readonly savedLabel = input($localize`:@@productCombobox.saved:In your stack`);
  /** Underline the typed text inside each name (the My stack add box, mock-up 3h). */
  readonly highlight = input(false);
  /**
   * `large` is the My stack add box (mock-up 3h): a 48px field-recipe input with 16px
   * text, and 52px rows. `default` is unchanged for every other caller.
   */
  readonly size = input<'default' | 'large'>('default');

  /** A product was chosen. The query and the results clear. */
  readonly picked = output<ProductComboboxItem>();
  /**
   * Enter on a {@link saved} row, the active one (AECI-2476). Aria never selects it.
   * It is not a pick: nothing clears, and the host says why nothing was added.
   */
  readonly savedPicked = output<ProductComboboxItem>();
  /** Text for the host's single polite live region: the result count, or the failure. */
  readonly announce = output<string>();
  /**
   * The trimmed query, on every change of the text box, including the `''` a pick
   * or the clear button leaves (AECI-1377, §4.7.6). Additive: a host that does not
   * listen is unchanged. The vendor create form uses it to prefill a request.
   */
  readonly queryChange = output<string>();
  /**
   * The query whose finished search offered no row (after `exclude`), so a host
   * can say "No product matches {query}." outside the popup (AECI-1377). Not
   * emitted for a failed search or a query under two letters.
   */
  readonly noMatch = output<string>();

  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  private readonly comboboxDirective = viewChild.required(Combobox);
  /** The `ngListbox`, present only while the popup shows rows. */
  private readonly popupListbox = viewChild<Listbox<ProductComboboxItem>>(Listbox);

  /** The text box value, two-way with `ngCombobox`. */
  protected readonly query = signal('');
  /** Popup state, two-way with `ngCombobox`. Aria opens it on input and closes
   *  it on Escape and on focus leaving. */
  protected readonly expanded = signal(false);
  /** The listbox selection, reset after every pick. */
  protected readonly selection = signal<ProductComboboxItem[]>([]);
  protected readonly phase = signal<Phase>('idle');
  private readonly results = signal<readonly ProductComboboxItem[]>([]);
  /** The query the shown results answer, for the empty-state sentence. */
  private readonly settledQuery = signal('');

  protected readonly savedSet = computed(() => new Set(this.saved()));

  protected readonly visible = computed(() => {
    const excluded = new Set(this.exclude());
    return this.results().filter((p) => !excluded.has(p.id));
  });

  /** Whether the box holds focus. Gates the state panel and a late reopen. */
  protected readonly focused = signal(false);
  /** Escape hides the panel until the next keystroke or ArrowDown. */
  protected readonly dismissed = signal(false);

  protected readonly hasList = computed(() => this.visible().length > 0);

  /** No row is active until the first arrow key (AECI-1860). Resets with the rows or the open state. */
  protected readonly navigated = listboxEntry({
    listbox: this.popupListbox,
    count: () => this.visible().length,
    resetOn: () => [this.visible(), this.expanded()],
  });

  /** Rows open with the combobox. State text (too short, searching, nothing,
   *  failed) shows while the box is focused, with the combobox collapsed. */
  protected readonly popupOpen = computed(() =>
    this.hasList()
      ? this.expanded()
      : this.focused() && !this.dismissed() && this.phase() !== 'idle',
  );

  protected readonly clearLabel = $localize`:@@productCombobox.clear:Clear the search`;
  private readonly defaultPlaceholder = $localize`:@@productCombobox.placeholder:Type a product name`;
  protected readonly placeholderText = computed(
    () => this.placeholder() ?? this.defaultPlaceholder,
  );

  protected readonly stateMessage = computed(() => {
    switch (this.phase()) {
      case 'short':
        return $localize`:@@productCombobox.short:Type at least two letters.`;
      case 'loading':
        return $localize`:@@productCombobox.loading:Searching…`;
      case 'error':
        return $localize`:@@productCombobox.failed:The search did not work. Try again.`;
      default: {
        const query = this.settledQuery();
        return $localize`:@@productCombobox.none:No published product matches “${query}:QUERY:”.`;
      }
    }
  });

  protected readonly iconClass = computed(
    () =>
      `pointer-events-none absolute ${this.size() === 'large' ? 'start-4' : 'start-3'} top-1/2 flex -translate-y-1/2 text-(--text-secondary)`,
  );

  protected readonly optionClass = computed(
    () =>
      `flex cursor-pointer items-center gap-3 rounded-mark ${this.size() === 'large' ? 'min-h-14 px-3 py-2' : 'px-2 py-2'} aria-disabled:cursor-default group-data-[navigated=true]:data-[active=true]:bg-(--surface-sunken)`,
  );

  private readonly nameSize = computed(() => (this.size() === 'large' ? 'text-t-14' : 'text-sm'));
  protected readonly nameClass = computed(
    () => `truncate ${this.nameSize()} font-semibold text-(--text-primary)`,
  );
  /** A saved row's name reads in secondary ink, as mock-up 3h draws it. */
  protected readonly nameSavedClass = computed(
    () => `truncate ${this.nameSize()} font-semibold text-(--text-secondary)`,
  );
  protected readonly vendorClass = computed(
    () => `truncate ${this.size() === 'large' ? 'text-t-13' : 'text-xs'} text-(--text-secondary)`,
  );

  /**
   * The name split around the first case-blind match of the query the rows answer:
   * `[before, match, after]`, or `null` when the name does not hold it.
   */
  protected matchParts(name: string): readonly [string, string, string] | null {
    const query = this.settledQuery();
    if (query === '') return null;
    const at = name.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
    if (at < 0) return null;
    return [name.slice(0, at), name.slice(at, at + query.length), name.slice(at + query.length)];
  }

  protected readonly inputClass = computed(() => {
    if (this.size() === 'large') {
      // The field recipe (`FIELD_INPUT_CLASS`): `aec-field-control` draws the 3:1 edge,
      // the red edge on `aria-invalid` and the Forest edge on focus. 48px tall, with
      // room for the leading glyph and the trailing clear button.
      return (
        'aec-field-control min-h-12 w-full rounded-control border bg-(--surface-base) py-2 ps-11 pe-16' +
        ' text-t-16 text-(--text-primary) placeholder:text-(--text-secondary)' +
        ' focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)' +
        ' aria-disabled:cursor-not-allowed'
      );
    }
    // The error tell is the border plus the caller's message. Until AECI-2088 this
    // red edge never showed: the `*` border rule was unlayered and beat it.
    const border = this.invalid()
      ? 'border [border-color:var(--status-error)]'
      : 'border border-(--border-default)';
    return (
      `w-full rounded-control ${border} bg-(--surface-base) py-2 ps-9 pe-16 text-sm` +
      ' text-(--text-primary) placeholder:text-(--text-secondary)' +
      ' focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)' +
      ' aria-disabled:cursor-not-allowed aria-disabled:bg-(--surface-sunken)'
    );
  });

  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Monotonic request id. A response is dropped unless it is still the latest. */
  private seq = 0;

  private readonly destroyRef = inject(DestroyRef);
  private readonly doc = inject(DOCUMENT);

  constructor() {
    // Aria expands on every keystroke. With no rows to point at, an expanded
    // combobox would announce a popup that is not there (axe aria-required-attr).
    effect(() => {
      if (this.expanded() && !this.hasList()) untracked(() => this.setExpanded(false));
    });
    this.destroyRef.onDestroy(() => {
      this.cancelPending();
      this.seq++;
    });
  }

  /** Move focus into the text box, for a caller whose "Change" button just
   *  brought the picker back. */
  focus(): void {
    this.field().nativeElement.focus();
  }

  /** Enter never submits the surrounding form. A replayed press is dropped, because
   *  `preventDefault` throws on a replay (AECI-1919, `core/event-replay.ts`). */
  protected onEnterKey(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    // Aria never selects a disabled row, so Enter on a saved one did nothing at all.
    const saved = this.activeSavedRow();
    if (saved !== null) this.savedPicked.emit(saved);
  }

  /** The active row, when the reader has moved onto one and it is a saved product. */
  private activeSavedRow(): ProductComboboxItem | null {
    if (!this.navigated()) return null;
    const activeId = this.popupListbox()?.activeDescendant();
    if (!activeId) return null;
    const productId = this.doc.getElementById(activeId)?.getAttribute('data-product-id');
    if (!productId || !this.savedSet().has(productId)) return null;
    return this.visible().find((p) => p.id === productId) ?? null;
  }

  protected onInput(event: Event): void {
    this.navigated.set(false);
    this.dismissed.set(false);
    this.schedule((event.target as HTMLInputElement).value);
  }

  protected clear(): void {
    this.query.set('');
    this.schedule('');
    this.focus();
  }

  protected onSelect(values: ProductComboboxItem[]): void {
    const chosen = values.at(-1);
    if (!chosen) return; // the reset below re-enters here with []
    if (this.savedSet().has(chosen.id)) {
      // A disabled option is never a pick, even if Aria lets one through.
      this.selection.set([]);
      return;
    }
    this.selection.set([]);
    this.query.set('');
    this.schedule('');
    this.picked.emit(chosen);
  }

  private schedule(raw: string): void {
    this.cancelPending();
    // Every keystroke makes an in-flight answer stale, including one that
    // lands during the pause before the next search starts.
    this.seq++;
    const query = raw.trim();
    this.queryChange.emit(query);
    if (query.length < PRODUCT_COMBOBOX_MIN_CHARS) {
      this.results.set([]);
      this.phase.set(query.length === 0 ? 'idle' : 'short');
      if (query.length === 0) this.setExpanded(false);
      return;
    }
    // Earlier rows stay up while the next search runs, so the list does not
    // flicker on every keystroke. The spinner says a newer answer is coming.
    this.phase.set('loading');
    this.timer = setTimeout(() => void this.run(query), PRODUCT_COMBOBOX_DEBOUNCE_MS);
  }

  private async run(query: string): Promise<void> {
    this.timer = null;
    const mine = this.seq;
    try {
      const page = await this.search()(query);
      if (mine !== this.seq) return;
      this.results.set(page.data);
      this.settledQuery.set(query);
      this.phase.set('done');
      // Rows that land after the keystroke reopen the list, unless the user
      // dismissed it or left the box.
      if (this.hasList() && this.focused() && !this.dismissed()) this.setExpanded(true);
      this.announce.emit(countAnnouncement(this.visible().length));
      if (this.visible().length === 0) this.noMatch.emit(query);
    } catch {
      if (mine !== this.seq) return;
      this.results.set([]);
      this.phase.set('error');
      this.announce.emit(
        $localize`:@@productCombobox.failedLive:The product search did not work. Try again.`,
      );
    }
  }

  /**
   * Open or close through the directive's own model. Setting only the local
   * signal is not enough: the two-way binding pushes a value down only when it
   * differs from the last one it pushed, and Aria's own `expanded.set(true)` on
   * input never went through that binding, so a local `false` after it would
   * look unchanged and never reach Aria.
   */
  private setExpanded(value: boolean): void {
    this.comboboxDirective().expanded.set(value);
    this.expanded.set(value);
  }

  private cancelPending(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

function countAnnouncement(count: number): string {
  if (count === 0) return $localize`:@@productCombobox.live.none:No products match.`;
  if (count === 1) return $localize`:@@productCombobox.live.one:1 product found.`;
  return $localize`:@@productCombobox.live.many:${count}:COUNT: products found.`;
}
