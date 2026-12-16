import { Injectable, computed, inject, signal } from '@angular/core';

import type { StackItem } from '@aeci/shared';

import { AuthService } from '../../auth/auth.service';
import { MyStackStore, type StackSaveOutcome } from './my-stack-store';
import type { StackFailure } from './stack-failure';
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
 *  - `reader`: signed in with a list the API serves. The button, its menus and the
 *    status row.
 *  - `hidden`: signed in, but the list is off or failed. Nothing shows.
 */
export type StackSaveView = 'neutral' | 'anon' | 'reader' | 'hidden';

/**
 * What the status row says. One line at a time. A `*-failed` line's sentence comes
 * from {@link StackSaveState.failure}, in the wording every My stack surface shares
 * (`stack-failure.ts`, AECI-2551). `undo-failed` keeps Undo, so the reader can try
 * again (AECI-2551). `saved-to` and `moved` name a group ({@link StackSaveState.statusGroup}).
 */
export type StackSaveLine =
  | 'saving'
  | 'removing'
  | 'added'
  | 'saved-to'
  | 'already'
  | 'moved'
  | 'removed'
  | 'restored'
  | 'save-failed'
  | 'remove-failed'
  | 'move-failed'
  | 'undo-failed';

/**
 * `StackSaveState`: the product hero's My stack state (AECI-2508, rebuilt by AECI-2565,
 * `MY_STACK_SPEC.md` §6). Provided by `aec-product-hero`, so the button and its menus
 * (`aec-stack-save-button`) and the status row under it (`aec-stack-save-status`) share
 * one state for one product. The list itself is `MyStackStore`'s.
 *
 * ── WHERE THE PRODUCT SITS ────────────────────────────────────────────────
 * A product can sit in more than one group, and in "no group" too: `stack_items` is
 * unique on (account, product, group), so each placement is its own item. The page
 * reads the placements from the list ({@link placements}), never from what this visit
 * did, so the menu shows the truth after a save in another tab. Choosing a group from
 * the "In my stack" menu leaves the product in that one group only (`moveTo`).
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
  /** Why the last `*-failed` line failed. `session` shows the sign-in step. */
  readonly failure = signal<StackFailure | null>(null);
  /**
   * The group a `saved-to` or `moved` line names, as it was called when the reader
   * chose it, or `null` for "Ungrouped". Kept as text, so a group renamed or deleted
   * later in another tab does not blank the line.
   */
  readonly statusGroup = signal<string | null>(null);

  /** The items the last removal took out, for Undo. */
  private removedItems: StackItem[] = [];

  /** Every item that holds this product: one per group it sits in. */
  readonly placements = computed<readonly StackItem[]>(() => {
    const id = this.productId();
    return id === null ? [] : this.store.items().filter((i) => i.product.id === id);
  });

  readonly inStack = computed(() => this.placements().length > 0);

  /** The reader's groups, in their order. */
  readonly groups = this.store.groups;

  private toggleEl: HTMLElement | null = null;
  private reconciled = false;

  /** The main button registers itself, so "Got it" and Undo can hand focus back to it. */
  registerToggle(el: HTMLElement | null): void {
    this.toggleEl = el;
  }

  focusToggle(): void {
    this.toggleEl?.focus();
  }

  /**
   * After hydration: find out who is reading. A signed-in reader's list loads, and a
   * save intent recorded before sign-in for this product is carried out, once. It
   * lands in no group: the reader chose no group before signing in.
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
      else await this.add();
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

  /**
   * "Add to my stack": save the product, in `groupId` or in no group (`null`, the
   * button's own press). A product already saved is left alone.
   */
  async add(groupId: string | null = null, groupLabel: string | null = null): Promise<void> {
    const id = this.productId();
    if (id === null || this.busy() || this.inStack()) return;
    this.busy.set(true);
    this.status.set('saving');
    const outcome = await this.store.save(id, 'product_page', groupId);
    this.busy.set(false);
    if (outcome === 'off') {
      this.view.set('hidden');
      return;
    }
    if (outcome !== 'added') {
      this.fail('save-failed', outcome);
      return;
    }
    this.failure.set(null);
    this.statusGroup.set(groupId === null ? null : groupLabel);
    this.status.set(groupId === null ? 'added' : 'saved-to');
  }

  /**
   * "Remove from my stack": every item that holds the product, in every group. The
   * line offers Undo, which saves each one again in the group it was in.
   */
  async remove(): Promise<void> {
    const id = this.productId();
    if (id === null || this.busy() || !this.inStack()) return;
    this.busy.set(true);
    this.status.set('removing');
    try {
      this.removedItems = await this.store.removeProduct(id);
      this.failure.set(null);
      this.status.set('removed');
    } catch (err) {
      if (this.store.availability() === 'off') this.view.set('hidden');
      // The list shown is the API's answer: a product still held in a group still
      // reads "In my stack", and the menu removes the rest. A removal another tab
      // already made is not a failure (`MyStackStore.removeItem`, AECI-2551).
      this.removedItems = [];
      this.fail('remove-failed', this.store.failureOf(err));
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * A group in the "In my stack" menu: leave the product in `groupId` (or in no group,
   * `null`) and nowhere else. One placement moves. Any other placement is removed, so
   * a product that sat in two groups ends in the one the reader chose (AECI-2565).
   */
  async moveTo(groupId: string | null, groupLabel: string | null = null): Promise<void> {
    const placed = this.placements();
    if (this.busy() || placed.length === 0) return;
    if (placed.length === 1 && placed[0]!.group_id === groupId) return;
    this.busy.set(true);
    this.status.set('saving');
    try {
      const keep = placed.find((i) => i.group_id === groupId) ?? placed[0]!;
      if (keep.group_id !== groupId) await this.store.moveItem(keep.id, groupId);
      for (const item of placed) {
        if (item.id !== keep.id) await this.store.removeItem(item.id);
      }
      this.failure.set(null);
      this.statusGroup.set(groupId === null ? null : groupLabel);
      this.status.set('moved');
    } catch (err) {
      if (this.store.availability() === 'off') {
        this.view.set('hidden');
        return;
      }
      this.fail('move-failed', this.store.failureOf(err));
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * Undo the last removal: save each item again, in the group it was in. The items
   * that did not save stay for the next Undo, and the line keeps its Undo button
   * (`undo-failed`, AECI-2551). A save the API answers "already there" counts as done.
   */
  async undo(): Promise<void> {
    if (this.busy() || this.removedItems.length === 0) return;
    const items = this.removedItems;
    this.busy.set(true);
    this.status.set('saving');
    const left: StackItem[] = [];
    let failed: StackSaveOutcome = 'added';
    for (const item of items) {
      let outcome = await this.store.save(item.product.id, 'product_page', item.group_id);
      // The group went away meanwhile (`404`, the store has re-read): keep the product,
      // in no group.
      if (outcome === 'stale' && item.group_id !== null) {
        outcome = await this.store.save(item.product.id, 'product_page', null);
      }
      if (outcome !== 'added') {
        left.push(item);
        failed = outcome;
      }
    }
    this.removedItems = left;
    this.busy.set(false);
    if (failed === 'off') {
      this.view.set('hidden');
      return;
    }
    if (left.length > 0) {
      this.fail('undo-failed', failed);
      return;
    }
    this.failure.set(null);
    this.status.set('restored');
  }

  /**
   * Show a failure. When the session ended, the press is kept as the signed-out button
   * keeps it (`stack-save-intent.ts`), so the save completes after sign-in (AECI-2551).
   */
  private fail(line: StackSaveLine, kind: StackSaveOutcome): void {
    const failure: StackFailure = kind === 'added' || kind === 'off' ? 'error' : kind;
    const id = this.productId();
    // A save or an Undo is an "Add to my stack" press. A removal or a move is not.
    if (
      failure === 'session' &&
      id !== null &&
      (line === 'save-failed' || line === 'undo-failed')
    ) {
      recordStackSaveIntent(id);
    }
    this.failure.set(failure);
    this.status.set(line);
  }
}
