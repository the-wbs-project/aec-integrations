import { DOCUMENT } from '@angular/common';
import { Component, Injector, afterNextRender, computed, inject, signal } from '@angular/core';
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
  STACK_GROUP_LABEL_MAX,
  STACK_MAX_GROUPS,
  STACK_MAX_ITEMS,
  StackGroupLabelSchema,
  type MyStackResponse,
  type StackGroup,
  type StackItem,
} from '@aeci/shared';

import { Analytics, type StackEditChange } from '../../analytics/analytics';
import { NotFound } from '../../not-found/not-found';
import { AecBreadcrumb, type BreadcrumbItem } from '../../shared/breadcrumb/breadcrumb';
import { AecButton } from '../../shared/button/button';
import { AecCard } from '../../shared/card/card';
import { AecSelect, type AecSelectOption } from '../../shared/aec-select/aec-select';
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import {
  ProductCombobox,
  type ProductComboboxItem,
  type ProductComboboxSearch,
} from '../../shared/product-combobox/product-combobox';
import { AccountApi } from '../account-api';
import { MyStackStore, isStackLimit } from './my-stack-store';
import { StackNotice } from './stack-notice';

/** One group as the page lays it out: a saved group, or "No group" (`group` null). */
interface GroupSection {
  readonly group: StackGroup | null;
  readonly items: readonly StackItem[];
}

/**
 * `/account/stack` (AECI-2218, `docs/MY_STACK_SPEC.md` §4 to §6, §11.1): the reader's
 * own My stack. Add, remove and group products, rename and reorder groups, download
 * the list, and delete it.
 *
 * ── PRIVATE, NEVER CACHED ─────────────────────────────────────────────────
 * The SSR Worker sends a signed-out visitor to sign in (`isAccountPath`), and every
 * `/account/*` path is never cacheable (`isNeverCacheablePath`). The server paints the
 * loading shell only. The list loads in `afterNextRender`, from the browser, through
 * `MyStackStore` (§4.5). When the API answers `404` because `MY_STACK_ENABLED` is off,
 * the page shows the site's "not found" page, so the feature looks absent.
 *
 * ── WORDS ──────────────────────────────────────────────────────────────────
 * Group wording never suggests an office, a location or a deal (§5). The examples are
 * "Preconstruction" and "Field tools". Every label is the reader's own, and it is
 * never sent to analytics (`Analytics.stackEdited` takes counts only).
 *
 * ── ACCESSIBILITY ─────────────────────────────────────────────────────────
 * One polite live region announces each change. Reordering is two buttons, "Move up"
 * and "Move down", so it needs no drag. Removing a row or a group moves focus to the
 * list heading. The delete confirmation is Spartan `BrnDialog` (focus trap, Escape,
 * focus return), as on `/account`.
 */
@Component({
  selector: 'aec-my-stack-page',
  imports: [
    AecBreadcrumb,
    AecButton,
    AecCard,
    AecSelect,
    BrnDialog,
    BrnDialogClose,
    BrnDialogContent,
    BrnDialogDescription,
    BrnDialogTitle,
    BrnDialogTrigger,
    AecFormSubmit,
    NotFound,
    ProductCombobox,
    RouterLink,
    StackNotice,
  ],
  templateUrl: './my-stack-page.html',
})
export class MyStackPage {
  protected readonly store = inject(MyStackStore);
  private readonly api = inject(AccountApi);
  private readonly analytics = inject(Analytics);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);

  protected readonly maxItems = STACK_MAX_ITEMS;
  protected readonly maxGroups = STACK_MAX_GROUPS;
  protected readonly labelMax = STACK_GROUP_LABEL_MAX;

  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly linkClass =
    'text-(--accent-primary) underline underline-offset-2 hover:text-(--accent-primary-hover) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)';

  protected readonly crumbs: readonly BreadcrumbItem[] = [
    { label: $localize`:@@myStack.crumb.account:Your account`, link: '/account' },
    { label: $localize`:@@myStack.crumb.stack:My stack` },
  ];

  protected readonly csvUrl = this.api.stackExportUrl('csv');
  protected readonly jsonUrl = this.api.stackExportUrl('json');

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
  protected readonly full = computed(() => this.itemCount() >= STACK_MAX_ITEMS);
  protected readonly groupsFull = computed(() => this.store.groups().length >= STACK_MAX_GROUPS);

  /** Saved groups in order, then "No group" when it holds any product. */
  protected readonly sections = computed<GroupSection[]>(() => {
    const items = this.store.items();
    const groups = this.store.groups();
    const out: GroupSection[] = groups.map((g) => ({
      group: g,
      items: items.filter((i) => i.group_id === g.id),
    }));
    const loose = items.filter((i) => i.group_id === null);
    if (loose.length > 0) out.push({ group: null, items: loose });
    return out;
  });

  /** The group choices for the picker and each row: "No group", then each group. */
  protected readonly groupOptions = computed<AecSelectOption[]>(() => [
    { value: null, label: $localize`:@@myStack.group.none:No group` },
    ...this.store.groups().map((g) => ({ value: g.id, label: g.label })),
  ]);

  // ─── Add a product ───────────────────────────────────────────────────────
  protected readonly addGroupId = signal<string | null>(null);
  protected readonly adding = signal(false);
  protected readonly addError = signal('');
  protected readonly search: ProductComboboxSearch = (query) => this.api.searchProducts(query);
  /** The products already in the chosen group. The picker leaves them out. A product
   *  may sit in several groups, so one saved elsewhere is still offered. */
  protected readonly savedIds = computed(() => {
    const groupId = this.addGroupId();
    return this.store
      .items()
      .filter((i) => i.group_id === groupId)
      .map((i) => i.product.id);
  });

  // ─── Groups ──────────────────────────────────────────────────────────────
  protected readonly newGroupLabel = signal('');
  protected readonly newGroupError = signal('');
  protected readonly creatingGroup = signal(false);
  /** The group being renamed, with its draft label. */
  protected readonly renaming = signal<{ id: string; label: string } | null>(null);
  protected readonly renameError = signal('');
  /** One write at a time on the list, so two edits never race. */
  protected readonly busy = signal(false);
  protected readonly editError = signal('');

  // ─── Delete the whole list ───────────────────────────────────────────────
  protected readonly deleting = signal(false);
  protected readonly deleteFailed = signal(false);

  private readonly titleSvc = inject(Title);
  private readonly metaSvc = inject(Meta);

  constructor() {
    this.titleSvc.setTitle($localize`:@@myStack.metaTitle:My stack · AEC Integrations`);
    // A private, per-reader page. Never indexed.
    this.metaSvc.updateTag({ name: 'robots', content: 'noindex' });
    // Browser only. A fresh read on every visit: another tab may have changed it.
    afterNextRender(() => void this.store.load(true));
  }

  protected retry(): void {
    void this.store.load(true);
  }

  // ─── Add ─────────────────────────────────────────────────────────────────

  protected async onPicked(product: ProductComboboxItem): Promise<void> {
    if (this.adding()) return;
    this.adding.set(true);
    this.addError.set('');
    const outcome = await this.store.save(product.id, 'stack_page', this.addGroupId());
    this.adding.set(false);
    switch (outcome) {
      case 'added':
        this.announce($localize`:@@myStack.add.done:Added ${product.name}:NAME: to your stack.`);
        break;
      case 'limit':
        this.addError.set(
          $localize`:@@myStack.add.limit:Your stack holds ${STACK_MAX_ITEMS}:MAX: products, the most it can. Remove one to add another.`,
        );
        break;
      case 'off':
        break;
      default:
        this.addError.set($localize`:@@myStack.add.failed:Could not add that product. Try again.`);
    }
  }

  // ─── Items ───────────────────────────────────────────────────────────────

  protected async moveItem(item: StackItem, groupId: string | null): Promise<void> {
    if (groupId === item.group_id) return;
    const ok = await this.edit('item_moved', () => this.api.moveStackItem(item.id, groupId));
    if (ok) {
      const target = this.groupLabel(groupId);
      this.announce(
        $localize`:@@myStack.item.moved:Moved ${item.product.name}:NAME: to ${target}:GROUP:.`,
      );
    }
  }

  protected async removeItem(item: StackItem): Promise<void> {
    const ok = await this.edit('item_removed', () => this.api.removeStackItem(item.id));
    if (ok) {
      this.announce(
        $localize`:@@myStack.item.removed:Removed ${item.product.name}:NAME: from your stack.`,
      );
      this.focusListHeading();
    }
  }

  // ─── Groups ──────────────────────────────────────────────────────────────

  protected async createGroup(): Promise<void> {
    if (this.creatingGroup()) return;
    const parsed = StackGroupLabelSchema.safeParse(this.newGroupLabel());
    if (!parsed.success) {
      this.newGroupError.set(this.labelErrorText());
      this.focusById('stack-new-group');
      return;
    }
    this.newGroupError.set('');
    this.creatingGroup.set(true);
    try {
      await this.store.write(() => this.api.createStackGroup(parsed.data));
      this.analytics.stackEdited({ change: 'group_created', ...this.store.counts() });
      this.newGroupLabel.set('');
      this.announce($localize`:@@myStack.group.created:Added the group ${parsed.data}:LABEL:.`);
    } catch (err) {
      this.newGroupError.set(
        isStackLimit(err)
          ? $localize`:@@myStack.group.limit:You can have up to ${STACK_MAX_GROUPS}:MAX: groups.`
          : $localize`:@@myStack.group.createFailed:Could not add the group. Try again.`,
      );
    } finally {
      this.creatingGroup.set(false);
    }
  }

  protected startRename(group: StackGroup): void {
    this.renameError.set('');
    this.renaming.set({ id: group.id, label: group.label });
    this.focusAfterRender(`stack-rename-${group.id}`);
  }

  protected setRenameDraft(label: string): void {
    const current = this.renaming();
    if (current) this.renaming.set({ ...current, label });
  }

  protected cancelRename(group: StackGroup): void {
    this.renaming.set(null);
    this.renameError.set('');
    this.focusAfterRender(`stack-group-rename-btn-${group.id}`);
  }

  protected async saveRename(group: StackGroup): Promise<void> {
    const draft = this.renaming();
    if (!draft || draft.id !== group.id) return;
    const parsed = StackGroupLabelSchema.safeParse(draft.label);
    if (!parsed.success) {
      this.renameError.set(this.labelErrorText());
      this.focusById(`stack-rename-${group.id}`);
      return;
    }
    const ok = await this.edit('group_renamed', () =>
      this.api.renameStackGroup(group.id, parsed.data),
    );
    if (ok) {
      this.renaming.set(null);
      this.announce(
        $localize`:@@myStack.group.renamed:Renamed the group to ${parsed.data}:LABEL:.`,
      );
      this.focusAfterRender(`stack-group-rename-btn-${group.id}`);
    }
  }

  /** Move a group one place up (`-1`) or down (`1`). */
  protected async moveGroup(group: StackGroup, step: -1 | 1): Promise<void> {
    const ids = this.store.groups().map((g) => g.id);
    const from = ids.indexOf(group.id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to]!, ids[from]!];
    const ok = await this.edit('groups_reordered', () => this.api.reorderStackGroups(ids));
    if (ok) {
      this.announce(
        $localize`:@@myStack.group.moved:Moved ${group.label}:LABEL: to position ${to + 1}:POSITION: of ${ids.length}:TOTAL:.`,
      );
      // Keep focus on the pressed button, which moved with its group. At an end that
      // button disables, so focus goes to the other one.
      const atEnd = step === -1 ? to === 0 : to === ids.length - 1;
      const pressed = step === -1 ? 'up' : 'down';
      const other = step === -1 ? 'down' : 'up';
      this.focusAfterRender(`stack-group-${atEnd ? other : pressed}-${group.id}`);
    }
  }

  protected async deleteGroup(group: StackGroup): Promise<void> {
    const ok = await this.edit('group_deleted', () => this.api.deleteStackGroup(group.id));
    if (ok) {
      this.announce(
        $localize`:@@myStack.group.deleted:Deleted the group ${group.label}:LABEL:. Its products are now in No group.`,
      );
      this.focusListHeading();
    }
  }

  // ─── Download and delete ─────────────────────────────────────────────────

  protected onDownload(format: 'json' | 'csv'): void {
    this.analytics.stackDownloaded({ format, ...this.store.counts() });
  }

  protected async onConfirmDelete(dialog: BrnDialog): Promise<void> {
    if (this.deleting()) return;
    this.deleting.set(true);
    this.deleteFailed.set(false);
    const deleted = this.store.counts();
    try {
      await this.store.write(() => this.api.deleteStack());
      this.analytics.stackDeleted(deleted);
      dialog.close();
      this.announce($localize`:@@myStack.delete.done:Your stack is deleted.`);
      this.focusListHeading();
    } catch {
      this.deleteFailed.set(true);
    } finally {
      this.deleting.set(false);
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  protected groupLabel(groupId: string | null): string {
    if (groupId === null) return $localize`:@@myStack.group.none:No group`;
    return this.store.groups().find((g) => g.id === groupId)?.label ?? '';
  }

  protected isFirst(group: StackGroup): boolean {
    return this.store.groups()[0]?.id === group.id;
  }

  protected isLast(group: StackGroup): boolean {
    const groups = this.store.groups();
    return groups[groups.length - 1]?.id === group.id;
  }

  protected inputValue(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  /** Run one list edit. Analytics get the change kind and the counts after it. */
  private async edit(
    change: StackEditChange,
    call: () => Promise<MyStackResponse>,
  ): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.editError.set('');
    try {
      await this.store.write(call);
      this.analytics.stackEdited({ change, ...this.store.counts() });
      return true;
    } catch {
      if (this.store.availability() !== 'off') {
        this.editError.set(
          $localize`:@@myStack.edit.failed:Could not save that change. Try again.`,
        );
      }
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  private labelErrorText(): string {
    return $localize`:@@myStack.group.labelError:Enter a group name of 1 to ${STACK_GROUP_LABEL_MAX}:MAX: characters.`;
  }

  private announce(text: string): void {
    this.announcement.set(text);
  }

  private focusListHeading(): void {
    this.focusAfterRender('stack-list-heading');
  }

  private focusById(id: string): void {
    this.doc.getElementById(id)?.focus();
  }

  /** Focus an element once the change that renders it has painted. */
  private focusAfterRender(id: string): void {
    afterNextRender(() => this.focusById(id), { injector: this.injector });
  }
}
