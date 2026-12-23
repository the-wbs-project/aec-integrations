import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { HttpErrorResponse, type HttpResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  afterNextRender,
  computed,
  inject,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { Meta, Title } from '@angular/platform-browser';
import { RouterLink } from '@angular/router';
import {
  BrnDialog,
  BrnDialogClose,
  BrnDialogContent,
  BrnDialogDescription,
  BrnDialogTitle,
  BrnDialogTrigger,
} from '@spartan-ng/brain/dialog';

import {
  STACK_MAX_GROUPS,
  STACK_MAX_ITEMS,
  sameStackGroupLabel,
  type MyStackResponse,
  type StackGroup,
  type StackItem,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';

import { Analytics, type StackEditChange } from '../../analytics/analytics';
import { ADD_PRODUCT_TOPIC } from '../../contact/contact-topics';
import { NotFound } from '../../not-found/not-found';
import { AecSelect, type AecSelectOption } from '../../shared/aec-select/aec-select';
import { AecBreadcrumb, type BreadcrumbItem } from '../../shared/breadcrumb/breadcrumb';
import { AecButton } from '../../shared/button/button';
import { AecCard } from '../../shared/card/card';
import { EmptyState } from '../../shared/empty-state/empty-state';
import { FIELD_ERROR_CLASS, FIELD_LABEL_CLASS } from '../../shared/form-field/form-field-classes';
import { AecIcon } from '../../shared/icon/icon';
import {
  ProductCombobox,
  type ProductComboboxItem,
  type ProductComboboxSearch,
} from '../../shared/product-combobox/product-combobox';
import { RowActionsMenu, type RowAction } from '../../shared/row-actions-menu/row-actions-menu';
import { AccountApi } from '../account-api';
import { MyStackStore, type StackSaveOutcome } from './my-stack-store';
import {
  stackFailureText,
  stackFullText,
  stackGroupsFullText,
  stackLimitKind,
  type StackFailure,
} from './stack-failure';
import { StackGroupForm } from './stack-group-form';
import { StackItemRow, stackRowId } from './stack-item-row';
import { STACK_PRIVACY_FRAGMENT, StackNotice } from './stack-notice';
import { StackPageMatches } from './stack-page-matches';
import { StackSessionEnded } from './stack-session-ended';
import { StackTotalsControl } from './stack-totals-control';

/** The list shows the "Filter your list" box from this many products (§6, phase 2). */
export const STACK_FILTER_FROM = 15;

/** What the inline undo line can put back. */
type Undo =
  | { readonly kind: 'item'; readonly item: StackItem }
  | { readonly kind: 'group'; readonly group: StackGroup; readonly index: number };

/** One line in a group: a saved product, or the undo line where a removed one was. */
type Row =
  | { readonly kind: 'item'; readonly item: StackItem }
  | { readonly kind: 'undo'; readonly item: StackItem };

/**
 * One block of the list. `group` is a saved group. `ungrouped` holds the products in no
 * group and has a heading only once a group exists (`loose` is the same block with no
 * heading). `group-undo` is the undo line where a deleted empty group was.
 */
interface Section {
  readonly key: string;
  readonly kind: 'group' | 'ungrouped' | 'loose' | 'group-undo';
  readonly group: StackGroup | null;
  readonly rows: readonly Row[];
  /** Products saved in the block, whatever the filter shows. */
  readonly count: number;
  /** Products the filter shows in the block. The same as `count` with no filter. */
  readonly shown: number;
}

const GROUP_ACTION = {
  rename: 'rename',
  up: 'up',
  down: 'down',
  delete: 'delete',
} as const;

/**
 * `/account/stack` (AECI-2218, rebuilt by AECI-2507 to the mock-ups signed off on
 * 2026-12-10, `docs/design/mockups/my-stack-2026-12/` screens 3a to 3i and 4,
 * `docs/MY_STACK_SPEC.md` §6 "The stack page"): the reader's own My stack.
 *
 * ── LAYOUT ──────────────────────────────────────────────────────────────────
 * The title and a one-line lead. The add box, full width. The list, with a sidebar
 * holding the privacy card (the totals control) and the downloads. "Delete my stack" is a
 * quiet link at the foot of the page. An empty stack shows `aec-empty-state` in place of
 * the list, and the add box takes focus.
 *
 * ── PRIVATE, NEVER CACHED ─────────────────────────────────────────────────
 * The SSR Worker sends a signed-out visitor to sign in (`isAccountPath`), and every
 * `/account/*` path is never cacheable (`isNeverCacheablePath`). The server paints the
 * loading shell only. The list loads in `afterNextRender`, from the browser, through
 * `MyStackStore` (§4.5). When the API answers `404` because `MY_STACK_ENABLED` is off,
 * the page shows the site's "not found" page, so the feature looks absent.
 *
 * ── FEEDBACK AND UNDO ──────────────────────────────────────────────────────
 * Every save shows a visible status as well as the polite live region. A removed product
 * turns into "Removed Revit. Undo" in place, and an empty group that was deleted turns
 * into the same line. The line clears on the next action or when the reader leaves.
 * Undo saves the product again, into the same group. A group that holds products asks
 * first (mock-up 3g). A move says "Moved to Field tools." on the moved row, and focus
 * follows the row (ruling R4).
 *
 * ── WHEN A SAVE FAILS (AECI-2551) ───────────────────────────────────────────
 * One sentence per kind of failure, shared with the product page and the totals
 * control (`stack-failure.ts`). A failure that means this page was out of date has
 * already re-read the list (`MyStackStore.write`), so the counts, groups and add box
 * show the server's list, and the line says so. A session that ended shows one
 * "Sign in again" step at the top of the page, and in a dialog that was open. A full
 * stack and a full set of groups each show a sentence tied to their control.
 *
 * ── WORDS AND PRIVACY ───────────────────────────────────────────────────────
 * Group wording never suggests an office, a location or a deal (§5). Analytics get the
 * change kind and counts only (§4.4): no product id, no label, no match set.
 *
 * ── ACCESSIBILITY ─────────────────────────────────────────────────────────
 * One polite live region announces each change. Each row and each group has one actions
 * menu (`RowActionsMenu`). Reordering is "Move up" and "Move down", so it needs no drag.
 * Focus lands on what the action produced: the undo button, the moved row, the group's
 * menu. Both confirmations are title-first Spartan dialogs (`DESIGN.md` "Dialogs").
 */
@Component({
  selector: 'aec-my-stack-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // AECI-2550: the whole page is private to analytics. `ph-no-capture` keeps PostHog's
  // autocapture, replay and the web-vitals targets (`posthog-web-vitals-sanitizer.ts`)
  // off every product name, group name and control on it.
  host: { class: 'ph-no-capture' },
  imports: [
    AecBreadcrumb,
    AecButton,
    AecCard,
    AecIcon,
    AecSelect,
    BrnDialog,
    BrnDialogClose,
    BrnDialogContent,
    BrnDialogDescription,
    BrnDialogTitle,
    BrnDialogTrigger,
    EmptyState,
    NgTemplateOutlet,
    NotFound,
    ProductCombobox,
    RouterLink,
    RowActionsMenu,
    StackGroupForm,
    StackItemRow,
    StackNotice,
    StackSessionEnded,
    StackTotalsControl,
  ],
  providers: [StackPageMatches],
  templateUrl: './my-stack-page.html',
})
export class MyStackPage {
  protected readonly store = inject(MyStackStore);
  protected readonly matches = inject(StackPageMatches);
  private readonly api = inject(AccountApi);
  private readonly analytics = inject(Analytics);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly titleSvc = inject(Title);
  private readonly metaSvc = inject(Meta);

  protected readonly maxItems = STACK_MAX_ITEMS;
  protected readonly filterFrom = STACK_FILTER_FROM;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly privacyFragment = STACK_PRIVACY_FRAGMENT;
  protected readonly addProductTopic = ADD_PRODUCT_TOPIC;
  protected readonly linkClass =
    'text-(--accent-primary) underline underline-offset-2 hover:text-(--accent-primary-hover)';

  protected readonly crumbs: readonly BreadcrumbItem[] = [
    { label: $localize`:@@myStack.crumb.account:Your account`, link: '/account' },
    { label: $localize`:@@myStack.crumb.stack:My stack` },
  ];

  /** The full stack's and the full groups' sentences, tied to their controls. */
  protected readonly fullText = stackFullText();
  protected readonly groupsFullText = stackGroupsFullText();

  private readonly combobox = viewChild(ProductCombobox);
  private readonly groupDeleteDialog = viewChild<BrnDialog>('groupDeleteDialog');

  /** The first read has not settled. */
  protected readonly loading = computed(() => {
    const a = this.store.availability();
    return a === 'unknown' || a === 'loading';
  });

  /** The page's one polite live region. */
  protected readonly announcement = signal('');

  protected readonly loadStatus = computed(() => {
    if (this.loading()) return $localize`:@@myStack.loadStatus.loading:Loading your stack…`;
    if (this.store.availability() === 'ready') {
      return $localize`:@@myStack.loadStatus.loaded:Your stack has loaded.`;
    }
    return '';
  });

  protected readonly itemCount = computed(() => this.store.items().length);
  protected readonly groupCount = computed(() => this.store.groups().length);
  protected readonly full = computed(() => this.itemCount() >= STACK_MAX_ITEMS);
  protected readonly groupsFull = computed(() => this.groupCount() >= STACK_MAX_GROUPS);
  /** Nothing saved at all: the empty state shows, and the delete link hides. */
  protected readonly empty = computed(() => this.itemCount() === 0 && this.groupCount() === 0);

  // ─── Transient feedback ──────────────────────────────────────────────────
  /** The inline undo line, or `null`. Cleared by the next action. */
  protected readonly undo = signal<Undo | null>(null);
  /** The row that just moved, and where to. Cleared by the next action. */
  protected readonly moved = signal<{ itemId: string; label: string } | null>(null);
  /** The visible status line under the list header: saving, saved, or a failure. */
  protected readonly listStatus = signal('');
  protected readonly editError = signal('');
  /** One write at a time on the list, so two edits never race. */
  protected readonly busy = signal(false);

  // ─── Add a product ───────────────────────────────────────────────────────
  protected readonly addGroupChoice = signal<string | null>(null);
  /** The add box's group, or `null` for Ungrouped. Falls back once a group is deleted. */
  protected readonly addGroupId = computed(() => {
    const id = this.addGroupChoice();
    return id !== null && this.store.groups().some((g) => g.id === id) ? id : null;
  });
  protected readonly adding = signal(false);
  protected readonly addError = signal('');
  /** The visible line under the add box after a save. */
  protected readonly addStatus = signal('');
  /** The query whose search found nothing, for the "Ask us to list it" line. */
  protected readonly noMatchQuery = signal('');
  protected readonly search: ProductComboboxSearch = (query) => this.api.searchProducts(query);
  /** Saved products show in the results as "In your stack" and cannot be added again. */
  protected readonly savedIds = computed(() => [...this.store.savedProductIds()]);

  /** "Ungrouped", then each group, for the add box's picker. */
  protected readonly groupOptions = computed<AecSelectOption[]>(() => [
    { value: null, label: this.ungroupedLabel },
    ...this.store.groups().map((g) => ({ value: g.id, label: g.label })),
  ]);

  // ─── Groups ──────────────────────────────────────────────────────────────
  protected readonly newGroupOpen = signal(false);
  protected readonly newGroupError = signal('');
  /** The group whose header is the rename form, or `null`. */
  protected readonly renamingId = signal<string | null>(null);
  protected readonly renameError = signal('');
  /** The group the delete dialog asks about. */
  protected readonly pendingGroupDelete = signal<StackGroup | null>(null);
  private readonly newGroupForm = viewChild<StackGroupForm>('newGroupForm');
  private readonly renameForm = viewChild<StackGroupForm>('renameForm');

  // ─── Filter your list (phase 2) ──────────────────────────────────────────
  protected readonly showFilter = computed(() => this.itemCount() >= STACK_FILTER_FROM);
  /**
   * The box's text. It clears whenever the box hides or shows again (AECI-2476), so a
   * list that drops below {@link STACK_FILTER_FROM} and grows back never filters by
   * text the reader can no longer see.
   */
  protected readonly filter = linkedSignal({ source: this.showFilter, computation: () => '' });
  private readonly activeFilter = computed(() =>
    this.showFilter() ? this.filter().trim().toLocaleLowerCase() : '',
  );
  /** True while the box filters the list: each group header reads "2 of 4 products". */
  protected readonly filtering = computed(() => this.activeFilter() !== '');

  // ─── Delete the whole list ───────────────────────────────────────────────
  protected readonly deleting = signal(false);
  /** Why "Delete my stack" failed, or `null`. */
  protected readonly deleteFailure = signal<StackFailure | null>(null);
  protected readonly groupDeleting = signal(false);
  /** Why deleting a group that holds products failed, or `null`. */
  protected readonly groupDeleteFailure = signal<StackFailure | null>(null);

  // ─── Download (AECI-2551) ────────────────────────────────────────────────
  /** The download in flight, so a second press waits. */
  protected readonly downloading = signal<'json' | 'csv' | null>(null);
  protected readonly downloadError = signal('');

  protected readonly ungroupedLabel = $localize`:@@myStack.group.ungrouped:Ungrouped`;

  /** The list's blocks, in order, with the undo line where the removed thing was. */
  protected readonly sections = computed<Section[]>(() => {
    const items = this.store.items();
    const groups = this.store.groups();
    const undo = this.undo();
    const needle = this.activeFilter();
    const known = new Set(groups.map((g) => g.id));
    const shown = (item: StackItem) =>
      needle === '' ||
      item.product.name.toLocaleLowerCase().includes(needle) ||
      (item.product.vendor_name ?? '').toLocaleLowerCase().includes(needle);

    const rowsFor = (groupId: string | null): { rows: Row[]; count: number; shown: number } => {
      const own = items.filter((i) => i.group_id === groupId);
      const rows: Row[] = own.filter(shown).map((item) => ({ kind: 'item', item }));
      const shownCount = rows.length;
      if (undo?.kind === 'item') {
        const home =
          undo.item.group_id !== null && known.has(undo.item.group_id) ? undo.item.group_id : null;
        if (home === groupId) {
          const at = rows.findIndex(
            (r) => compareText(r.item.product.name, undo.item.product.name) > 0,
          );
          rows.splice(at < 0 ? rows.length : at, 0, { kind: 'undo', item: undo.item });
        }
      }
      return { rows, count: own.length, shown: shownCount };
    };

    const out: Section[] = groups.map((group) => ({
      key: group.id,
      kind: 'group',
      group,
      ...rowsFor(group.id),
    }));
    if (undo?.kind === 'group') {
      out.splice(Math.min(undo.index, out.length), 0, {
        key: `undo-${undo.group.id}`,
        kind: 'group-undo',
        group: undo.group,
        rows: [],
        count: 0,
        shown: 0,
      });
    }
    const loose = rowsFor(null);
    if (loose.rows.length > 0) {
      out.push({
        key: 'ungrouped',
        kind: groups.length > 0 ? 'ungrouped' : 'loose',
        group: null,
        ...loose,
      });
    }
    // The filter hides a group with nothing to show. Without one, every group shows,
    // an empty group included.
    return needle === '' ? out : out.filter((s) => s.kind === 'group-undo' || s.rows.length > 0);
  });

  /** The filter is on and nothing on the list matches it. */
  protected readonly filterMissed = computed(
    () => this.activeFilter() !== '' && this.sections().every((s) => s.rows.length === 0),
  );

  constructor() {
    this.titleSvc.setTitle($localize`:@@myStack.metaTitle:My stack · AEC Integrations`);
    // A private, per-reader page. Never indexed.
    this.metaSvc.updateTag({ name: 'robots', content: 'noindex' });
    // Browser only. A fresh read on every visit: another tab may have changed it.
    afterNextRender(() => {
      void this.store.load(true).then(() => {
        // An empty stack: the add box is the call to action (mock-up 3a).
        if (this.store.availability() === 'ready' && this.empty()) {
          this.focusAfterRender('stack-add-product');
        }
      });
    });
  }

  protected retry(): void {
    void this.store.load(true);
  }

  // ─── Add ─────────────────────────────────────────────────────────────────

  protected onQueryChange(query: string): void {
    if (query !== this.noMatchQuery()) this.noMatchQuery.set('');
  }

  protected async onPicked(product: ProductComboboxItem): Promise<void> {
    if (this.adding()) return;
    this.clearTransient();
    this.adding.set(true);
    this.addError.set('');
    this.addStatus.set($localize`:@@myStack.status.saving:Saving…`);
    const groupId = this.addGroupId();
    const outcome = await this.store.save(product.id, 'stack_page', groupId);
    this.adding.set(false);
    if (outcome === 'added') {
      const text =
        groupId === null
          ? $localize`:@@myStack.add.done:Added ${product.name}:NAME: to your stack.`
          : $localize`:@@myStack.add.doneGroup:Added ${product.name}:NAME: to ${this.groupLabel(groupId)}:GROUP:.`;
      this.addStatus.set(text);
      this.announce(text);
    } else {
      this.addStatus.set('');
      // A full stack disables the box, and the hint under it says why (AECI-2551).
      if (outcome !== 'limit') this.addError.set(this.outcomeText(outcome));
    }
    // Focus stays in the box, so the reader adds the next one (mock-up 3h).
    this.combobox()?.focus();
  }

  /**
   * Enter on a result marked "In your stack" (AECI-2476). Nothing is added,
   * so the line under the box says why, in place of any earlier "Added …".
   */
  protected onSavedPicked(): void {
    if (this.adding()) return;
    this.clearTransient();
    const text = $localize`:@@myStack.add.already:Already in your stack.`;
    this.addStatus.set(text);
    this.announce(text);
  }

  // ─── Items ───────────────────────────────────────────────────────────────

  protected async moveItem(item: StackItem, groupId: string | null): Promise<void> {
    if (groupId === item.group_id) return;
    this.clearTransient();
    const ok = await this.edit('item_moved', () => this.api.moveStackItem(item.id, groupId));
    if (!ok) return;
    this.listStatus.set('');
    const label = this.groupLabel(groupId);
    // When the target already held the product, the API drops the moved row: the one
    // left is the target's.
    const landed =
      this.store.items().find((i) => i.product.id === item.product.id && i.group_id === groupId) ??
      null;
    if (landed) {
      this.moved.set({ itemId: landed.id, label });
      this.focusAfterRender(stackRowId(landed.id));
    }
    this.announce(
      $localize`:@@myStack.item.movedLive:Moved ${item.product.name}:NAME: to ${label}:GROUP:.`,
    );
  }

  protected async removeItem(item: StackItem): Promise<void> {
    this.clearTransient();
    const ok = await this.edit('item_removed', () => this.api.removeStackItem(item.id));
    if (!ok) return;
    this.listStatus.set('');
    this.undo.set({ kind: 'item', item });
    this.announce(
      $localize`:@@myStack.item.removedLive:Removed ${item.product.name}:NAME: from your stack. Undo is where it was.`,
    );
    this.focusAfterRender('stack-undo');
  }

  // ─── Undo ────────────────────────────────────────────────────────────────

  protected async undoLast(): Promise<void> {
    const undo = this.undo();
    if (!undo || this.busy()) return;
    if (undo.kind === 'item') await this.undoRemove(undo.item);
    else await this.undoGroupDelete(undo.group, undo.index);
  }

  /** Save the product again, into its group if that group is still there. */
  private async undoRemove(item: StackItem): Promise<void> {
    const groupId =
      item.group_id !== null && this.store.groups().some((g) => g.id === item.group_id)
        ? item.group_id
        : null;
    this.busy.set(true);
    this.editError.set('');
    this.listStatus.set($localize`:@@myStack.status.saving:Saving…`);
    const outcome = await this.store.save(item.product.id, 'stack_page', groupId);
    this.busy.set(false);
    if (outcome !== 'added') {
      this.listStatus.set('');
      this.editError.set(this.outcomeText(outcome));
      return;
    }
    this.undo.set(null);
    const text = $localize`:@@myStack.item.restored:${item.product.name}:NAME: is back in your stack.`;
    this.listStatus.set(text);
    this.announce(text);
    const back = this.store
      .items()
      .find((i) => i.product.id === item.product.id && i.group_id === groupId);
    if (back) this.focusAfterRender(stackRowId(back.id));
  }

  /** Add the group again under its name, then put it back in its place. */
  private async undoGroupDelete(group: StackGroup, index: number): Promise<void> {
    const ok = await this.edit('group_created', () => this.api.createStackGroup(group.label));
    if (!ok) return;
    // The group is back. A second press would only meet the duplicate refusal.
    this.undo.set(null);
    const groups = this.store.groups();
    const added = groups.find((g) => g.label === group.label) ?? groups.at(-1) ?? null;
    if (added && index < groups.length - 1) {
      const ids = groups.map((g) => g.id).filter((id) => id !== added.id);
      ids.splice(index, 0, added.id);
      await this.edit('groups_reordered', () => this.api.reorderStackGroups(ids));
    }
    this.undo.set(null);
    const text = $localize`:@@myStack.group.restored:The group ${group.label}:LABEL: is back.`;
    this.listStatus.set(text);
    this.announce(text);
    if (added) this.focusAfterRender(this.groupActionsId(added.id));
  }

  // ─── Groups ──────────────────────────────────────────────────────────────

  protected toggleNewGroup(): void {
    // At 20 groups the button stays focusable (`aria-disabled`) and says why (AECI-2551).
    if (this.groupsFull() && !this.newGroupOpen()) return;
    if (this.newGroupOpen()) {
      this.closeNewGroup();
      return;
    }
    this.clearTransient();
    this.renamingId.set(null);
    this.newGroupError.set('');
    this.newGroupOpen.set(true);
  }

  protected closeNewGroup(): void {
    this.newGroupOpen.set(false);
    this.newGroupError.set('');
    this.focusAfterRender('stack-new-group-button');
  }

  protected async createGroup(label: string): Promise<void> {
    if (this.busy()) return;
    this.newGroupError.set('');
    this.busy.set(true);
    this.listStatus.set($localize`:@@myStack.status.saving:Saving…`);
    try {
      await this.store.write(() => this.api.createStackGroup(label));
      this.analytics.stackEdited({ change: 'group_created', ...this.store.counts() });
      this.newGroupOpen.set(false);
      const text = $localize`:@@myStack.group.created:Added the group ${label}:LABEL:.`;
      this.listStatus.set(text);
      this.announce(text);
      const created = this.store.groups().at(-1);
      this.focusAfterRender(created ? this.groupActionsId(created.id) : 'stack-new-group-button');
    } catch (err) {
      this.listStatus.set('');
      const kind = this.store.failureOf(err);
      this.newGroupError.set(
        kind === 'duplicate' ? this.duplicateText(label) : (this.failureText(kind, err) ?? ''),
      );
      this.newGroupForm()?.focus();
    } finally {
      this.busy.set(false);
    }
  }

  /** Each group header's menu, by group id. The first has no Move up, the last no
   *  Move down. */
  protected readonly groupActions = computed(() => {
    const groups = this.store.groups();
    return new Map(
      groups.map((group, i): [string, RowAction[]] => {
        const actions: RowAction[] = [
          { id: GROUP_ACTION.rename, label: $localize`:@@myStack.group.rename:Rename` },
        ];
        if (i > 0) {
          actions.push({ id: GROUP_ACTION.up, label: $localize`:@@myStack.group.up:Move up` });
        }
        if (i < groups.length - 1) {
          actions.push({
            id: GROUP_ACTION.down,
            label: $localize`:@@myStack.group.down:Move down`,
          });
        }
        actions.push({
          id: GROUP_ACTION.delete,
          label: $localize`:@@myStack.group.delete:Delete group`,
          destructive: true,
          divided: true,
        });
        return [group.id, actions];
      }),
    );
  });

  protected groupActionsLabel(group: StackGroup): string {
    return $localize`:@@myStack.group.actions:Actions for the ${group.label}:LABEL: group`;
  }

  protected groupActionsId(groupId: string): string {
    return `stack-group-actions-${groupId}`;
  }

  /** Runs inside the menu item's click, so the delete dialog may open from here. */
  protected onGroupAction(group: StackGroup, id: string): void {
    switch (id) {
      case GROUP_ACTION.rename:
        this.clearTransient();
        this.newGroupOpen.set(false);
        this.renameError.set('');
        this.renamingId.set(group.id);
        break;
      case GROUP_ACTION.up:
        void this.moveGroup(group, -1);
        break;
      case GROUP_ACTION.down:
        void this.moveGroup(group, 1);
        break;
      case GROUP_ACTION.delete:
        this.askDeleteGroup(group);
        break;
    }
  }

  protected cancelRename(group: StackGroup): void {
    this.renamingId.set(null);
    this.renameError.set('');
    this.focusAfterRender(this.groupActionsId(group.id));
  }

  protected async saveRename(group: StackGroup, label: string): Promise<void> {
    if (this.busy()) return;
    this.renameError.set('');
    this.busy.set(true);
    this.listStatus.set($localize`:@@myStack.status.saving:Saving…`);
    try {
      await this.store.write(() => this.api.renameStackGroup(group.id, label));
      this.analytics.stackEdited({ change: 'group_renamed', ...this.store.counts() });
      this.renamingId.set(null);
      const text = $localize`:@@myStack.group.renamed:Renamed the group to ${label}:LABEL:.`;
      this.listStatus.set(text);
      this.announce(text);
      this.focusAfterRender(this.groupActionsId(group.id));
    } catch (err) {
      this.listStatus.set('');
      const kind = this.store.failureOf(err);
      this.renameError.set(
        kind === 'duplicate' ? this.duplicateText(label) : (this.failureText(kind, err) ?? ''),
      );
      // A group another tab deleted is gone from the re-read list: close its form.
      if (!this.store.groups().some((g) => g.id === group.id)) {
        this.renamingId.set(null);
        this.editError.set(this.failureText(kind, err) ?? '');
        this.focusListHeading();
        return;
      }
      this.renameForm()?.focus();
    } finally {
      this.busy.set(false);
    }
  }

  /** Move a group one place up (`-1`) or down (`1`). Focus stays on its menu button. */
  protected async moveGroup(group: StackGroup, step: -1 | 1): Promise<void> {
    this.clearTransient();
    const ids = this.store.groups().map((g) => g.id);
    const from = ids.indexOf(group.id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to]!, ids[from]!];
    const ok = await this.edit('groups_reordered', () => this.api.reorderStackGroups(ids));
    if (!ok) return;
    const text = $localize`:@@myStack.group.moved:Moved ${group.label}:LABEL: to position ${to + 1}:POSITION: of ${ids.length}:TOTAL:.`;
    this.listStatus.set(text);
    this.announce(text);
    this.focusAfterRender(this.groupActionsId(group.id));
  }

  /** An empty group goes at once, with undo. One that holds products asks first. */
  private askDeleteGroup(group: StackGroup): void {
    if (this.groupItemCount(group.id) === 0) {
      void this.deleteEmptyGroup(group);
      return;
    }
    this.clearTransient();
    this.groupDeleteFailure.set(null);
    this.pendingGroupDelete.set(group);
    this.groupDeleteDialog()?.open();
  }

  private async deleteEmptyGroup(group: StackGroup): Promise<void> {
    this.clearTransient();
    const index = this.store.groups().findIndex((g) => g.id === group.id);
    const ok = await this.edit('group_deleted', () => this.api.deleteStackGroup(group.id));
    if (!ok) return;
    this.listStatus.set('');
    this.undo.set({ kind: 'group', group, index });
    this.announce(
      $localize`:@@myStack.group.deletedEmptyLive:Deleted the group ${group.label}:LABEL:. Undo is where it was.`,
    );
    this.focusAfterRender('stack-undo');
  }

  protected async onConfirmGroupDelete(dialog: BrnDialog): Promise<void> {
    const group = this.pendingGroupDelete();
    if (!group || this.groupDeleting()) return;
    this.groupDeleting.set(true);
    this.groupDeleteFailure.set(null);
    const count = this.groupItemCount(group.id);
    const ok = await this.edit('group_deleted', () => this.api.deleteStackGroup(group.id));
    this.groupDeleting.set(false);
    if (!ok) {
      // Another tab already deleted it (`404`, the list is re-read): it is gone, as
      // asked. Close the dialog and say the page now shows the latest list.
      if (!this.store.groups().some((g) => g.id === group.id)) {
        dialog.close();
        this.pendingGroupDelete.set(null);
        this.focusListHeading();
        return;
      }
      this.groupDeleteFailure.set(this.lastFailure);
      this.editError.set('');
      return;
    }
    dialog.close();
    this.pendingGroupDelete.set(null);
    const text =
      count === 1
        ? $localize`:@@myStack.group.deletedOne:Deleted the group ${group.label}:LABEL:. Its product is now in Ungrouped.`
        : $localize`:@@myStack.group.deletedMany:Deleted the group ${group.label}:LABEL:. Its ${count}:COUNT: products are now in Ungrouped.`;
    this.listStatus.set(text);
    this.announce(text);
    this.focusListHeading();
  }

  // ─── Download and delete ─────────────────────────────────────────────────

  /**
   * "Download CSV" and "Download JSON" (§4.7, AECI-2551). Fetched in script, not a plain
   * link: with the session gone a link saved the API's error body as the file, and the
   * page said nothing. A `401` goes through the store's session rule, so the reader
   * sees "Sign in again". Any other failure shows a line under the buttons. The file is
   * the API's own body, saved under the API's own file name. The API still answers
   * `private, no-store`, so neither the browser nor the edge keeps a copy.
   */
  protected async onDownload(format: 'json' | 'csv'): Promise<void> {
    if (this.downloading() !== null || this.itemCount() === 0) return;
    this.downloading.set(format);
    this.downloadError.set('');
    try {
      const res = await this.store.withSession(() => this.api.downloadStack(format));
      if (!res.body) throw new Error('empty download');
      saveFile(this.doc, res.body, exportFileName(res, format));
      this.analytics.stackDownloaded({ format, ...this.store.counts() });
    } catch (err) {
      if (this.store.failureOf(err) === 'session') return;
      if (isStatus(err, 404)) {
        // The switch went off between the page and the press: the page hides.
        await this.store.load(true);
        if (this.store.availability() === 'off') return;
      }
      this.downloadError.set(
        isStatus(err, 429)
          ? (stackFailureText('rate') ?? '')
          : $localize`:@@myStack.download.failed:Could not download your stack. Try again.`,
      );
    } finally {
      this.downloading.set(null);
    }
  }

  protected onOpenDeleteStack(): void {
    this.clearTransient();
    this.deleteFailure.set(null);
  }

  protected async onConfirmDelete(dialog: BrnDialog): Promise<void> {
    if (this.deleting()) return;
    this.deleting.set(true);
    this.deleteFailure.set(null);
    const deleted = this.store.counts();
    try {
      await this.store.write(() => this.api.deleteStack());
      this.analytics.stackDeleted(deleted);
      dialog.close();
      this.clearTransient();
      this.listStatus.set('');
      this.announce($localize`:@@myStack.delete.done:Your stack is deleted.`);
      this.focusAfterRender('stack-add-product');
    } catch (err) {
      if (this.store.availability() !== 'off') this.deleteFailure.set(this.store.failureOf(err));
    } finally {
      this.deleting.set(false);
    }
  }

  /** A dialog's failure line. `null` for a session that ended: the step shows instead. */
  protected dialogFailureText(kind: StackFailure): string | null {
    return stackFailureText(kind);
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  protected groupLabel(groupId: string | null): string {
    if (groupId === null) return this.ungroupedLabel;
    return this.store.groups().find((g) => g.id === groupId)?.label ?? '';
  }

  protected groupItemCount(groupId: string): number {
    return this.store.items().filter((i) => i.group_id === groupId).length;
  }

  protected movedLabel(itemId: string): string | null {
    const moved = this.moved();
    return moved?.itemId === itemId ? moved.label : null;
  }

  protected worksWith(productId: string): number | null {
    return this.matches.others()?.get(productId) ?? null;
  }

  protected inputValue(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  /** The undo line, the moved mark and the last status last until the next action (§6). */
  private clearTransient(): void {
    this.undo.set(null);
    this.moved.set(null);
    this.listStatus.set('');
    this.editError.set('');
    this.addError.set('');
    this.addStatus.set('');
    this.downloadError.set('');
  }

  /** Why the last {@link edit} failed. */
  private lastFailure: StackFailure = 'error';

  /** Run one list edit. Analytics get the change kind and the counts after it. */
  private async edit(
    change: StackEditChange,
    call: () => Promise<MyStackResponse>,
  ): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.editError.set('');
    this.listStatus.set($localize`:@@myStack.status.saving:Saving…`);
    try {
      await this.store.write(call);
      this.analytics.stackEdited({ change, ...this.store.counts() });
      return true;
    } catch (err) {
      this.listStatus.set('');
      this.lastFailure = this.store.failureOf(err);
      if (this.store.availability() !== 'off') {
        this.editError.set(this.failureText(this.lastFailure, err) ?? '');
      }
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * The shared sentence for a failed write (`stack-failure.ts`). `null` only for a
   * session that ended, whose step shows instead. A duplicate outside the group form
   * (an Undo of a group another tab made again) reads as the plain failure.
   */
  private failureText(kind: StackFailure, err: unknown): string | null {
    if (kind === 'session') return null;
    return (
      stackFailureText(kind, kind === 'limit' ? stackLimitKind(err) : 'items') ??
      stackFailureText('error')
    );
  }

  /** The sentence for a save that did not add. Empty when nothing should show. */
  private outcomeText(outcome: Exclude<StackSaveOutcome, 'added'>): string {
    return outcome === 'off' ? '' : (stackFailureText(outcome) ?? '');
  }

  /**
   * "You already have a group called Field tools.", naming the group as stored
   * (AECI-2551). The store re-read the list on the `409`, so a group another tab just
   * made is here. If it is not, the sentence names no group, so it never repeats the
   * reader's own typing back as if it were the stored name.
   */
  private duplicateText(label: string): string {
    const taken = this.store.groups().find((g) => sameStackGroupLabel(g.label, label));
    return taken
      ? $localize`:@@myStack.group.duplicate:You already have a group called ${taken.label}:LABEL:.`
      : $localize`:@@myStack.group.duplicateUnnamed:You already have a group with that name.`;
  }

  private announce(text: string): void {
    this.announcement.set(text);
  }

  private focusListHeading(): void {
    this.focusAfterRender('stack-list-heading');
  }

  /** Focus an element once the change that renders it has painted. */
  private focusAfterRender(id: string): void {
    afterNextRender(() => this.doc.getElementById(id)?.focus(), { injector: this.injector });
  }
}

function isStatus(err: unknown, status: number): boolean {
  return err instanceof HttpErrorResponse && err.status === status;
}

/** The file name the API sent (`Content-Disposition`), or a dated fallback. */
function exportFileName(res: HttpResponse<Blob>, format: 'json' | 'csv'): string {
  const header = res.headers.get('Content-Disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(header);
  return match?.[1] ?? `my-stack.${format}`;
}

/** Hand a fetched file to the browser as a download. Browser only: a click handler. */
function saveFile(doc: Document, body: Blob, name: string): void {
  const url = URL.createObjectURL(body);
  const link = doc.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  doc.body.appendChild(link);
  link.click();
  link.remove();
  // Some browsers read the URL after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
