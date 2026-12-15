import { Combobox, ComboboxPopup, ComboboxWidget } from '@angular/aria/combobox';
import { Listbox, Option } from '@angular/aria/listbox';
import { OverlayModule } from '@angular/cdk/overlay';
import {
  Component,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { PerformanceProductRef } from '@aeci/shared/api/vendor-performance';

import { AecIcon } from '../shared/icon/icon';
import { listboxEntry } from '../shared/listbox-entry/listbox-entry';
import { isReplayedEvent } from '../core/event-replay';
import { PERF_LABEL } from './performance-classes';

/** At or below this many products the filter is a plain select (§1.1 amendment point 2). */
export const PICKER_SELECT_MAX = 10;

/** Matches the list shows at once. Typing narrows it; the foot says how many match. */
const PICKER_LIST_MAX = 50;

/** One option. `null` id is "All products". */
interface PickerOption {
  readonly id: string | null;
  readonly name: string;
}

/**
 * The product filter (AECI-941, §5.2 item 1, ruled 2026-12-15).
 *
 * Ten products or fewer: a plain `<select>`. More: a searchable picker over the
 * vendor's own products (`scope.products`), an editable Angular Aria combobox over an
 * Aria listbox (ADR 0010), the house pattern of `admin/console/record-picker.ts`. It
 * filters in memory: the list is the vendor's own products, already on the page, so it
 * sends no request. The shared `<aec-product-combobox>` searches every published product,
 * not one vendor's, so it does not fit. No row is active until the first arrow key, so
 * Enter never picks a row nobody heard.
 */
@Component({
  selector: 'aec-perf-product-picker',
  imports: [AecIcon, Combobox, ComboboxPopup, ComboboxWidget, Listbox, Option, OverlayModule],
  host: { class: 'flex min-w-0 flex-col gap-2' },
  template: `
    @if (products().length <= selectMax) {
      <label [for]="inputId()" [class]="labelClass" i18n="@@performance.picker.label"
        >Product</label
      >
      <select
        [id]="inputId()"
        class="aec-field-control min-h-11 w-full max-w-xs rounded-control border bg-(--surface-base) px-3 text-t-14 text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
        [value]="selected()?.id ?? ''"
        (change)="onSelectChange($event)"
        data-perf-product-select
      >
        <option value="" i18n="@@performance.picker.all">All products</option>
        @for (p of products(); track p.id) {
          <option [value]="p.id">{{ p.name }}</option>
        }
      </select>
    } @else {
      <label [for]="inputId()" [class]="labelClass" i18n="@@performance.picker.label"
        >Product</label
      >
      <div class="relative w-full max-w-sm" #origin>
        <span
          class="pointer-events-none absolute start-3 top-1/2 flex -translate-y-1/2 text-(--text-secondary)"
        >
          <aec-icon name="search" decorative [size]="4" />
        </span>
        <input
          ngCombobox
          #cb="ngCombobox"
          [id]="inputId()"
          type="text"
          autocomplete="off"
          spellcheck="false"
          [(value)]="query"
          [(expanded)]="expanded"
          (input)="onInput()"
          (keydown.enter)="onEnter($event)"
          (keydown.escape)="onEscape($event)"
          [placeholder]="placeholder()"
          [attr.aria-describedby]="inputId() + '-current'"
          class="aec-field-control min-h-11 w-full rounded-control border bg-(--surface-base) py-2 ps-9 pe-3 text-t-14 text-(--text-primary) placeholder:text-(--text-secondary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
          data-perf-product-combobox
        />
        <ng-template
          [cdkConnectedOverlay]="{ origin, usePopover: 'inline', matchWidth: true }"
          [cdkConnectedOverlayOpen]="expanded() && options().length > 0"
        >
          <div class="aec-popover mt-1 w-full min-w-[16rem] overflow-hidden" data-perf-picker-popup>
            <ng-template ngComboboxPopup [combobox]="cb" popupType="listbox">
              <ul
                ngComboboxWidget
                ngListbox
                #listbox="ngListbox"
                [(value)]="selection"
                (valueChange)="onPick($event)"
                [activeDescendant]="navigated() ? listbox.activeDescendant() : undefined"
                [attr.data-navigated]="navigated()"
                focusMode="activedescendant"
                selectionMode="explicit"
                i18n-aria-label="@@performance.picker.list"
                aria-label="Products"
                class="group m-0 flex max-h-[min(20rem,50vh)] list-none flex-col gap-1 overflow-y-auto p-2"
              >
                @for (o of options(); track o.id ?? '') {
                  <li
                    ngOption
                    [value]="o"
                    [label]="o.name"
                    class="cursor-pointer rounded-mark px-2 py-2 text-t-14 text-(--text-primary) group-data-[navigated=true]:data-[active=true]:bg-(--surface-sunken)"
                    data-perf-picker-option
                  >
                    {{ o.name }}
                  </li>
                }
              </ul>
              <p
                class="m-0 border-t border-(--border-default) px-3 py-2 text-t-13 text-(--text-secondary)"
              >
                {{ matchLine() }}
              </p>
            </ng-template>
          </div>
        </ng-template>
      </div>
      <p [id]="inputId() + '-current'" class="sr-only">{{ currentLine() }}</p>
    }
  `,
})
export class PerformanceProductPicker {
  readonly inputId = input.required<string>();
  readonly products = input.required<readonly PerformanceProductRef[]>();
  readonly selected = input<PerformanceProductRef | null>(null);
  /** The picked product id, or null for every product. */
  readonly productChange = output<string | null>();
  /** One sentence for the page's polite region. */
  readonly announce = output<string>();

  protected readonly selectMax = PICKER_SELECT_MAX;
  protected readonly labelClass = PERF_LABEL;

  protected readonly query = signal('');
  protected readonly expanded = signal(false);
  protected readonly selection = signal<PickerOption[]>([]);

  private readonly comboboxDirective = viewChild(Combobox);
  private readonly popupListbox = viewChild<Listbox<PickerOption>>(Listbox);

  private readonly matches = computed(() => {
    const q = this.query().trim().toLowerCase();
    const all = this.products();
    return q ? all.filter((p) => p.name.toLowerCase().includes(q)) : all;
  });

  protected readonly options = computed<readonly PickerOption[]>(() => {
    const list: PickerOption[] = this.query().trim()
      ? []
      : [{ id: null, name: $localize`:@@performance.picker.allOption:All products` }];
    for (const p of this.matches().slice(0, PICKER_LIST_MAX)) list.push({ id: p.id, name: p.name });
    return list;
  });

  protected readonly navigated = listboxEntry({
    listbox: this.popupListbox,
    count: () => this.options().length,
    resetOn: () => [this.options(), this.expanded()],
  });

  protected readonly placeholder = computed(() => {
    const picked = this.selected();
    const n = this.products().length;
    return picked
      ? picked.name
      : $localize`:@@performance.picker.placeholder:All ${n}:COUNT: products. Type to search`;
  });

  protected readonly currentLine = computed(() => {
    const picked = this.selected();
    return picked
      ? $localize`:@@performance.picker.current:Showing ${picked.name}:NAME: only.`
      : $localize`:@@performance.picker.currentAll:Showing all products.`;
  });

  protected readonly matchLine = computed(() => {
    const shown = Math.min(this.matches().length, PICKER_LIST_MAX);
    const total = this.products().length;
    const q = this.query().trim();
    return q
      ? $localize`:@@performance.picker.matchLine:${this.matches().length}:MATCHED: of ${total}:TOTAL: products match "${q}:QUERY:"`
      : $localize`:@@performance.picker.listLine:Showing ${shown}:SHOWN: of ${total}:TOTAL: products. Type to narrow the list.`;
  });

  constructor() {
    // An expanded combobox with nothing to point at would announce a popup that is not there.
    effect(() => {
      if (this.expanded() && this.options().length === 0) untracked(() => this.setExpanded(false));
    });
  }

  protected onSelectChange(event: Event): void {
    const id = (event.target as HTMLSelectElement).value;
    this.productChange.emit(id || null);
  }

  protected onInput(): void {
    this.navigated.set(false);
    const n = this.matches().length;
    this.announce.emit(
      n === 1
        ? $localize`:@@performance.picker.live.one:1 product matches.`
        : $localize`:@@performance.picker.live.many:${n}:COUNT: products match.`,
    );
  }

  protected onEnter(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
  }

  protected onEscape(event: Event): void {
    if (!this.expanded()) return;
    if (!isReplayedEvent(event)) event.preventDefault();
    this.setExpanded(false);
  }

  protected onPick(values: PickerOption[]): void {
    const chosen = values.at(-1);
    if (!chosen) return;
    this.selection.set([]);
    this.query.set('');
    this.setExpanded(false);
    this.productChange.emit(chosen.id);
  }

  private setExpanded(value: boolean): void {
    this.comboboxDirective()?.expanded.set(value);
    this.expanded.set(value);
  }
}
