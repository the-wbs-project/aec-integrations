import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';

import type { StackGroup, StackItem } from '@aeci/shared';

import { AecIcon } from '../../shared/icon/icon';
import { LogoOrInitial } from '../../shared/logo-or-initial/logo-or-initial';
import { RowActionsMenu, type RowAction } from '../../shared/row-actions-menu/row-actions-menu';

/** The menu item id for "Remove". A move is `move:{groupId}`, or `move:` for Ungrouped. */
const REMOVE = 'remove';
const MOVE_PREFIX = 'move:';

/** The id of a saved row's name link (or its name block when unlisted), for focus. */
export function stackRowId(itemId: string): string {
  return `stack-item-${itemId}`;
}

/** The id of a saved row's actions trigger, for focus. */
export function stackRowActionsId(itemId: string): string {
  return `stack-item-actions-${itemId}`;
}

/**
 * One saved product on `/account/stack` (AECI-2507, `docs/MY_STACK_SPEC.md` §6, mock-ups
 * 3b, 3c, 3i and 4): the tile, the name and the vendor, then one actions menu.
 *
 * - The whole name cell is the link to the product page, at least 56px tall, so it is a
 *   44px target with room to spare. A product that left the catalog has no page, so the
 *   cell is plain text with "No longer listed".
 * - The tile is the product's logo, or its initial when there is none (§6). The stack read
 *   applies the public card's claimed test (`toProductLink`) before it sends `logo_url`
 *   and withholds an unlisted product's logo (AECI-2510), so an unclaimed listing never
 *   shows its logo off its own page (ADR 0059 floor 3). The tag passes `'server-filtered'`
 *   for that reason.
 * - The menu is `RowActionsMenu` (`DESIGN.md` "Row actions menu"): "Move to" each other
 *   group, Ungrouped included once a group exists, then "Remove" in the error colour.
 * - `movedTo` shows "Moved to {group}." on the row after a move (ruling R4). `worksWith`
 *   shows "Works with N others in your stack" (phase 2). From `sm` up they sit beside the
 *   menu. On a phone they sit under the vendor line, so the row stays one line wide.
 *
 * The host is the `<li>`, so the list stays a plain `ul > li`.
 */
@Component({
  // Attribute selector so the rendered DOM is a literal `<li>` in the parent list.
  // eslint-disable-next-line @angular-eslint/component-selector
  selector: 'li[aec-stack-item-row]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AecIcon, LogoOrInitial, NgTemplateOutlet, RouterLink, RowActionsMenu],
  host: {
    class: 'flex min-h-14 items-center gap-2',
    'data-testid': 'stack-item',
  },
  template: `
    @let p = item().product;
    @if (p.listed && p.slug) {
      <a
        [id]="rowId()"
        [routerLink]="['/products', p.slug]"
        [class]="cellClass()"
        class="group/row text-(--text-primary) no-underline"
        data-testid="stack-item-link"
      >
        <ng-container *ngTemplateOutlet="cell" />
      </a>
    } @else {
      <div [id]="rowId()" tabindex="-1" [class]="cellClass()">
        <ng-container *ngTemplateOutlet="cell" />
      </div>
    }
    <ng-template #cell>
      <aec-logo-or-initial
        [claimStatus]="'server-filtered'"
        [src]="p.logo_url"
        [name]="p.name"
        size="sm"
      />
      <span class="flex min-w-0 flex-col">
        <span
          class="truncate text-t-14 leading-[1.35] font-semibold group-hover/row:text-(--accent-primary) group-hover/row:underline group-hover/row:underline-offset-2"
          >{{ p.name }}</span
        >
        @if (!p.listed) {
          <span
            class="truncate text-t-13 leading-[1.35] text-(--text-secondary)"
            data-testid="stack-item-unlisted"
            i18n="@@myStack.item.unlisted"
            >No longer listed</span
          >
        } @else if (p.vendor_name) {
          <span
            class="truncate text-t-13 leading-[1.35] text-(--text-secondary)"
            data-testid="stack-item-vendor"
            >{{ p.vendor_name }}</span
          >
        }
        @if (movedTo(); as group) {
          <span
            class="mt-0.5 flex items-center gap-1.5 text-t-13 font-semibold text-(--accent-primary) sm:hidden"
          >
            <ng-container *ngTemplateOutlet="moved; context: { $implicit: group }" />
          </span>
        } @else if (worksWith(); as n) {
          <span class="text-t-13 leading-[1.35] text-(--text-secondary) sm:hidden">
            <ng-container *ngTemplateOutlet="payoff; context: { $implicit: n }" />
          </span>
        }
      </span>
    </ng-template>

    @if (movedTo(); as group) {
      <span
        class="flex shrink-0 items-center gap-1.5 text-t-13 font-semibold whitespace-nowrap text-(--accent-primary) max-sm:hidden"
        data-testid="stack-item-moved"
      >
        <ng-container *ngTemplateOutlet="moved; context: { $implicit: group }" />
      </span>
    } @else if (worksWith(); as n) {
      <span
        class="shrink-0 text-t-13 whitespace-nowrap text-(--text-secondary) max-sm:hidden"
        data-testid="stack-item-payoff"
      >
        <ng-container *ngTemplateOutlet="payoff; context: { $implicit: n }" />
      </span>
    }

    <ng-template #moved let-group>
      <aec-icon name="check" decorative [size]="3.5" />
      <span i18n="@@myStack.item.moved">Moved to {{ group }}.</span>
    </ng-template>

    <ng-template #payoff let-n>
      @if (n === 1) {
        <ng-container i18n="@@myStack.item.worksWithOne"
          >Works with <b class="font-semibold text-(--text-primary) tabular-nums">1</b> other in
          your stack</ng-container
        >
      } @else {
        <ng-container i18n="@@myStack.item.worksWithMany"
          >Works with <b class="font-semibold text-(--text-primary) tabular-nums">{{ n }}</b> others
          in your stack</ng-container
        >
      }
    </ng-template>

    <aec-row-actions-menu
      [label]="actionsLabel()"
      [actions]="actions()"
      [triggerId]="actionsId()"
      testId="stack-item-actions"
      (picked)="onPicked($event)"
    />
  `,
})
export class StackItemRow {
  readonly item = input.required<StackItem>();
  /** Every saved group, in order. The menu offers each one but the item's own. */
  readonly groups = input.required<readonly StackGroup[]>();
  /** The label the row just moved to, or `null`. */
  readonly movedTo = input<string | null>(null);
  /** Other stack products this one works with. `null` or `0` shows nothing. */
  readonly worksWith = input<number | null>(null);

  /** Move to this group id, or `null` for Ungrouped. */
  readonly move = output<string | null>();
  readonly remove = output<void>();

  protected readonly rowId = computed(() => stackRowId(this.item().id));
  protected readonly actionsId = computed(() => stackRowActionsId(this.item().id));

  protected readonly cellClass = computed(
    () =>
      'flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-mark py-2 focus-visible:outline-3 focus-visible:-outline-offset-3 focus-visible:outline-(--accent-primary)',
  );

  protected readonly actionsLabel = computed(
    () => $localize`:@@myStack.item.actions:Actions for ${this.item().product.name}:NAME:`,
  );

  protected readonly actions = computed<RowAction[]>(() => {
    const item = this.item();
    const groups = this.groups();
    const moves: RowAction[] = groups
      .filter((g) => g.id !== item.group_id)
      .map((g) => ({
        id: MOVE_PREFIX + g.id,
        label: $localize`:@@myStack.item.moveTo:Move to ${g.label}:GROUP:`,
      }));
    if (groups.length > 0 && item.group_id !== null) {
      moves.push({
        id: MOVE_PREFIX,
        label: $localize`:@@myStack.item.moveToUngrouped:Move to Ungrouped`,
      });
    }
    return [
      ...moves,
      {
        id: REMOVE,
        label: $localize`:@@myStack.item.remove:Remove`,
        destructive: true,
        divided: moves.length > 0,
      },
    ];
  });

  protected onPicked(id: string): void {
    if (id === REMOVE) {
      this.remove.emit();
    } else if (id.startsWith(MOVE_PREFIX)) {
      const groupId = id.slice(MOVE_PREFIX.length);
      this.move.emit(groupId === '' ? null : groupId);
    }
  }
}
