import { Injectable, computed, inject, signal } from '@angular/core';

import type { StackItem } from '@aeci/shared';

import { AuthService } from '../../auth/auth.service';
import { MyStackStore } from './my-stack-store';
import {
  clearStackSaveIntent,
  recordStackSaveIntent,
  takeStackSaveIntent,
} from './stack-save-intent';

/**
 * Who the hero's My stack controls are for.
 *
 *  - `neutral`: the server render and the first browser render. The same for every
 *    visitor: "Add to my stack", linking to sign-in.
 *  - `anon`: signed out. The same link, and a press records the save intent.
 *  - `reader`: signed in with a list the API serves. The toggle and its status row.
 *  - `hidden`: signed in, but the list is off or failed. Nothing shows.
 */
export type StackSaveView = 'neutral' | 'anon' | 'reader' | 'hidden';

/** What the status row says. One line at a time. */
export type StackSaveLine =
  | 'saving'
  | 'removing'
  | 'added'
  | 'already'
  | 'moved'
  | 'removed'
  | 'restored'
  | 'limit'
  | 'save-failed'
  | 'remove-failed'
  | 'move-failed';

/**
 * `StackSaveState`: the product hero's My stack state (AECI-2508, `MY_STACK_SPEC.md` §6,
 * mock-ups 1a, 1c to 1e). Provided by `aec-product-hero`, so the toggle in the actions
 * row (`aec-stack-save-button`) and the status row under it (`aec-stack-save-status`)
 * share one state for one product. The list itself is `MyStackStore`'s.
 *
 * Browser only: {@link reconcile} runs from `afterNextRender`, never during SSR.
 */
// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- one per product hero, provided by `aec-product-hero`
@Injectable()
export class StackSaveState {
  private readonly auth = inject(AuthService);
  private readonly store = inject(MyStackStore);

  readonly productId = signal<string | null>(null);
  readonly view = signal<StackSaveView>('neutral');
  readonly busy = signal(false);
  readonly status = signal<StackSaveLine | null>(null);

  /** The item this visit saved, which "Add to a group" moves. */
  private readonly savedItemId = signal<string | null>(null);
  /** The items the last removal took out, for Undo. */
  private removedItems: StackItem[] = [];

  readonly inStack = computed(() => {
    const id = this.productId();
    return id !== null && this.store.savedProductIds().has(id);
  });

  /** The item "Add to a group" moves, while it is still on the list. */
  readonly savedItem = computed(() => {
    const id = this.savedItemId();
    return id === null ? null : (this.store.items().find((i) => i.id === id) ?? null);
  });

  readonly groups = this.store.groups;

  private toggleEl: HTMLElement | null = null;
  private reconciled = false;

  /** The toggle registers itself, so "Got it" can hand focus back to it. */
  registerToggle(el: HTMLElement | null): void {
    this.toggleEl = el;
  }

  focusToggle(): void {
    this.toggleEl?.focus();
  }

  /**
   * After hydration: find out who is reading. A signed-in reader's list loads, and a
   * save intent recorded before sign-in for this product is carried out, once.
   */
  async reconcile(productId: string): Promise<void> {
    this.productId.set(productId);
    if (this.reconciled) return;
    this.reconciled = true;
    if (!this.auth.isConfigured()) return;
    try {
      if (!(await this.auth.isSignedIn())) {
        this.view.set('anon');
        return;
      }
      await this.store.load();
    } catch {
      this.view.set('hidden');
      return;
    }
    if (this.store.availability() !== 'ready') {
      this.view.set('hidden');
      return;
    }
    this.view.set('reader');
    if (takeStackSaveIntent(productId)) {
      if (this.inStack()) this.status.set('already');
      else await this.save();
    }
  }

  /**
   * Signed out: remember the press, then the sign-in dialog opens (AECI-2477). The button passes
   * its own product id, so a press is recorded from hydration on, even before
   * {@link reconcile} has run. A press before hydration is a plain link: it goes to
   * sign-in and records nothing, as with no script (§6).
   */
  recordIntent(productId: string): void {
    recordStackSaveIntent(productId);
  }

  /** The reader cancelled the sign-in dialog: forget the intent (AECI-2477). */
  clearIntent(): void {
    clearStackSaveIntent();
  }

  /** The toggle: save, or remove from every group. */
  async toggle(): Promise<void> {
    if (this.busy()) return;
    if (this.inStack()) await this.remove();
    else await this.save();
  }

  /** Undo the last removal: save each item again, in the group it was in. */
  async undo(): Promise<void> {
    if (this.busy() || this.removedItems.length === 0) return;
    const items = this.removedItems;
    this.busy.set(true);
    this.status.set('saving');
    let ok = true;
    for (const item of items) {
      let outcome = await this.store.save(item.product.id, 'product_page', item.group_id);
      // The group went away meanwhile: keep the product, in no group.
      if (outcome === 'error' && item.group_id !== null) {
        outcome = await this.store.save(item.product.id, 'product_page', null);
      }
      if (outcome !== 'added') ok = false;
    }
    this.removedItems = [];
    this.savedItemId.set(this.noGroupItemId());
    this.status.set(ok ? 'restored' : 'save-failed');
    this.busy.set(false);
  }

  /** "Add to a group": move the item this visit saved. */
  async moveTo(groupId: string | null): Promise<void> {
    const item = this.savedItem();
    if (this.busy() || item === null || item.group_id === groupId) return;
    this.busy.set(true);
    try {
      await this.store.moveItem(item.id, groupId);
      // A move onto a group that already held the product merges into that row.
      this.savedItemId.set(this.itemIdIn(groupId));
      // Back to no group: "Saved to your stack.", never "Saved to ." (AECI-2476).
      this.status.set(groupId === null ? 'added' : 'moved');
    } catch {
      this.status.set('move-failed');
    } finally {
      this.busy.set(false);
    }
  }

  private async save(): Promise<void> {
    const id = this.productId();
    if (id === null) return;
    this.busy.set(true);
    this.status.set('saving');
    const outcome = await this.store.save(id, 'product_page');
    this.busy.set(false);
    if (outcome === 'off') {
      this.view.set('hidden');
      return;
    }
    if (outcome === 'added') {
      this.savedItemId.set(this.noGroupItemId());
      this.status.set('added');
    } else {
      this.status.set(outcome === 'limit' ? 'limit' : 'save-failed');
    }
  }

  private async remove(): Promise<void> {
    const id = this.productId();
    if (id === null) return;
    this.busy.set(true);
    this.status.set('removing');
    try {
      this.removedItems = await this.store.removeProduct(id);
      this.savedItemId.set(null);
      this.status.set('removed');
    } catch {
      if (this.store.availability() === 'off') this.view.set('hidden');
      // The list shown is the API's answer: a product still held in a group still
      // reads "In my stack", and a second press removes the rest.
      this.removedItems = [];
      this.status.set('remove-failed');
    } finally {
      this.busy.set(false);
    }
  }

  private noGroupItemId(): string | null {
    return this.itemIdIn(null);
  }

  private itemIdIn(groupId: string | null): string | null {
    const id = this.productId();
    return (
      this.store.items().find((i) => i.product.id === id && i.group_id === groupId)?.id ?? null
    );
  }
}
