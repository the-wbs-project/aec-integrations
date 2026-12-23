import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { STACK_MATCHES_MAX_IDS } from '@aeci/shared';

import { AccountApi } from '../account-api';
import { MyStackStore } from './my-stack-store';

/**
 * The stack page's payoff (AECI-2507, `docs/MY_STACK_SPEC.md` §6 "The stack page", mock-up
 * 4): for each saved product, how many other products in the same stack it works with,
 * and how many integrations the stack holds between its products.
 *
 * One read of `GET /api/account/stack/matches` (§13) for the stack's own listed products.
 * The endpoint takes up to 100 ids, and a stack holds up to 200, so a full stack asks
 * twice. The list never waits for it: until it answers, and after a failure, every row
 * shows nothing. A change to the set of saved products asks again. A move or a rename
 * changes no product, so it asks nothing.
 *
 * Privacy (§4.4): the ids go to our own API only, never to analytics or a log.
 * Provided by the page, so it lives and dies with `/account/stack`.
 */
// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- page-scoped: lives and dies with /account/stack
@Injectable()
export class StackPageMatches {
  private readonly api = inject(AccountApi);
  private readonly store = inject(MyStackStore);

  /** Product id to the number of OTHER stack products it works with. `null` until read. */
  readonly others = signal<ReadonlyMap<string, number> | null>(null);
  /** Integrations between the stack's own products: each pair once. `null` until read. */
  readonly total = signal<number | null>(null);

  /** The listed product ids, sorted, as one key: the read reruns only when it changes. */
  private readonly key = computed(() => [...this.store.listedProductIds()].sort().join(','));

  private seq = 0;

  constructor() {
    effect(() => {
      const key = this.key();
      if (this.store.availability() !== 'ready') return;
      untracked(() => void this.read(key));
    });
  }

  private async read(key: string): Promise<void> {
    const mine = ++this.seq;
    const ids = key === '' ? [] : key.split(',');
    if (ids.length === 0) {
      this.others.set(new Map());
      this.total.set(0);
      return;
    }
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += STACK_MATCHES_MAX_IDS) {
      chunks.push(ids.slice(i, i + STACK_MATCHES_MAX_IDS));
    }
    try {
      const pages = await Promise.all(chunks.map((chunk) => this.api.getStackMatches(chunk)));
      if (mine !== this.seq) return;
      const others = new Map<string, number>();
      const pairs = new Set<string>();
      for (const page of pages) {
        for (const entry of page.data) {
          const partners = new Set(
            entry.matches.map((m) => m.product.id).filter((id) => id !== entry.product_id),
          );
          others.set(entry.product_id, partners.size);
          for (const partner of partners) {
            const [a, b] =
              entry.product_id < partner
                ? [entry.product_id, partner]
                : [partner, entry.product_id];
            pairs.add(`${a}\u0000${b}`);
          }
        }
      }
      this.others.set(others);
      this.total.set(pairs.size);
    } catch {
      // The payoff is extra. A failed read shows nothing and blocks nothing.
      if (mine !== this.seq) return;
      this.others.set(null);
      this.total.set(null);
    }
  }
}
