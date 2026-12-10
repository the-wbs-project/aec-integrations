import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, PLATFORM_ID, computed, inject, linkedSignal, signal } from '@angular/core';

import { firstValueFrom } from 'rxjs';

import { STACK_MATCHES_MAX_IDS, type StackMatch, type StackMatchesResponse } from '@aeci/shared';

import { Analytics, type StackFilterScope } from '../../analytics/analytics';
import { AuthService } from '../../auth/auth.service';
import { MyStackStore } from './my-stack-store';

/** One group the reader can scope the filter to. The label is shown to its owner only. */
export interface StackScopeOption {
  readonly id: string;
  readonly label: string;
}

/** The API the browse list and the sidebar counts read while the filter is on. */
export interface StackBrowseRequest {
  /** `GET /api/account/stack/products`, in place of `GET /api/products`. */
  readonly listPath: string;
  /** `GET /api/account/stack/products/facets`, in place of `GET /api/products/facets`. */
  readonly facetsPath: string;
  /** `{ group_id }` when one group is chosen, else empty. Never a label (§5). */
  readonly params: Readonly<Record<string, string>>;
  /**
   * How many times the products in scope have changed in this tab. Never sent: it only
   * tells the list and the counts to read again, and keys the Back restore, so a list
   * read before a change is never shown after it (AECI-2476).
   */
  readonly revision: number;
}

const STACK_LIST_PATH = '/api/account/stack/products';
const STACK_FACETS_PATH = '/api/account/stack/products/facets';

/**
 * `StackBrowseFilter`: "Works with my stack" and the match count on the browse pages
 * (AECI-2219, `docs/MY_STACK_SPEC.md` §13).
 *
 * ── WHO SEES IT ───────────────────────────────────────────────────────────
 * {@link available} is true only for a signed-in reader whose list has at least one
 * listed product (`MyStackStore.hasStack`). A signed-out reader, a tier with
 * `MY_STACK_ENABLED` off (`404`), an empty stack and a failed read all leave it false,
 * and then nothing here shows and the list reads the public API (§13, ruled
 * 2026-11-26).
 *
 * ── STATE ─────────────────────────────────────────────────────────────────
 * The on/off state and the chosen group live in this root service, in memory, for
 * the browser tab. They are never in the page URL (§15 ruling 7), never in storage,
 * and never on the server. They follow the reader from `/products` to a taxonomy page
 * and back, so Back to a filtered list shows it filtered. A reload starts off.
 *
 * ── CACHE NEUTRAL ─────────────────────────────────────────────────────────
 * Browser only. During SSR the store never loads, so {@link available} is false, the
 * list reads `GET /api/products`, and the cached HTML is the same for every reader
 * (`CACHE_STRATEGY.md` §6.1). Everything here appears after hydration.
 *
 * ── PRIVACY ───────────────────────────────────────────────────────────────
 * The group goes to the API by id only. Analytics get on/off, whole stack or one
 * group, and the list's counts: never a product id, a group id or a label (§4.4, §5).
 */
@Injectable({ providedIn: 'root' })
export class StackBrowseFilter {
  private readonly store = inject(MyStackStore);
  private readonly auth = inject(AuthService);
  // `HttpClient` direct, not `AccountApi`: that client is in the eager bundle, which
  // has no room to spare (`angular.json` `initial` budget). This service is lazy.
  private readonly http = inject(HttpClient);
  private readonly analytics = inject(Analytics);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  private readonly wanted = signal(false);
  private readonly wantedGroup = signal<string | null>(null);

  /** True when the filter and the match count may show (§13). */
  readonly available = computed(() => this.store.hasStack());

  /**
   * True for a signed-in reader whose list loaded with no listed product: the browse
   * pages show the one-line prompt in place of the filter (§13, ruling 9). False
   * signed out, while the tier's switch is off (`off`), during SSR and on a failed read.
   */
  readonly emptyPrompt = computed(
    () => this.store.availability() === 'ready' && this.store.listedProductIds().size === 0,
  );

  /**
   * The listed products the reader saved, for the "In your stack" mark on a browse
   * row, or `null` while the list is not loaded. Shown with the filter on or off.
   */
  readonly savedProductIds = computed<ReadonlySet<string> | null>(() =>
    this.store.availability() === 'ready' ? this.store.listedProductIds() : null,
  );

  /** The chosen group's own label, for the count line, or `null` for the whole stack. */
  readonly groupLabel = computed<string | null>(() => {
    const id = this.groupId();
    return id === null ? null : (this.scopeOptions().find((o) => o.id === id)?.label ?? null);
  });

  /**
   * The groups the reader can scope to, in their own order: each with at least one
   * listed product, because a group of only unlisted products matches nothing.
   */
  readonly scopeOptions = computed<readonly StackScopeOption[]>(() => {
    const withListed = new Set(
      this.store
        .items()
        .filter((item) => item.product.listed && item.group_id !== null)
        .map((item) => item.group_id),
    );
    return this.store
      .groups()
      .filter((group) => withListed.has(group.id))
      .map((group) => ({ id: group.id, label: group.label }));
  });

  /** The chosen group's id, or `null` for the whole stack. A deleted group falls back. */
  readonly groupId = computed<string | null>(() => {
    const id = this.wantedGroup();
    return id !== null && this.scopeOptions().some((o) => o.id === id) ? id : null;
  });

  readonly scope = computed<StackFilterScope>(() => (this.groupId() === null ? 'stack' : 'group'));

  /** True while the filter is on and can apply. */
  readonly active = computed(() => this.available() && this.wanted());

  /** The listed product ids the match count counts: the whole stack, or one group's. */
  readonly scopeProductIds = computed<ReadonlySet<string>>(() => {
    const groupId = this.groupId();
    if (groupId === null) return this.store.listedProductIds();
    return new Set(
      this.store
        .items()
        .filter((item) => item.product.listed && item.group_id === groupId)
        .map((item) => item.product.id),
    );
  });

  /**
   * The products in scope, as one string, so a change of contents is a change of value.
   * A move between groups changes the whole stack's set not at all, so it reads nothing
   * again. In memory only, and never sent.
   */
  private readonly scopeKey = computed(() =>
    // Ids, not names: a binary order is the right one (`API_CONTRACTS.md` §3.2).
    [...this.scopeProductIds()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(','),
  );

  /**
   * Counts each change of the products in scope in this tab (AECI-2476). The product
   * page, the stack page and the hero's Undo all change the list through
   * `MyStackStore`. The filtered list, its total and the sidebar counts were read for the
   * old list, so a change must read them again, on this page or on a Back to it.
   */
  private readonly revision = linkedSignal<string, number>({
    source: this.scopeKey,
    computation: (_key, previous) => (previous === undefined ? 0 : previous.value + 1),
  });

  /** The stack endpoints while the filter is on, else `null` (the public API). */
  readonly request = computed<StackBrowseRequest | null>(() => {
    if (!this.active()) return null;
    const groupId = this.groupId();
    const params: Record<string, string> = groupId === null ? {} : { group_id: groupId };
    return {
      listPath: STACK_LIST_PATH,
      facetsPath: STACK_FACETS_PATH,
      params,
      revision: this.revision(),
    };
  });

  /**
   * Every match read so far, by page product id, for the list as it was read. A new
   * list (a save, a move, a removal) starts it over: the matches name stack products.
   */
  private readonly matchCache = linkedSignal<unknown, ReadonlyMap<string, readonly StackMatch[]>>({
    source: () => this.store.stack(),
    computation: () => new Map(),
  });
  /** Ids being read now, each with the list it is read for. */
  private readonly inFlight = new Map<string, unknown>();

  private reconciled: Promise<void> | null = null;

  /**
   * Find a signed-in reader and read their list. Browser only, once per tab: a later
   * call shares the first. Any failure leaves the feature hidden.
   */
  reconcile(): Promise<void> {
    if (!this.isBrowser) return Promise.resolve();
    this.reconciled ??= (async () => {
      try {
        if (!this.auth.isConfigured()) return;
        if (!(await this.auth.isSignedIn())) return;
        await this.store.load();
      } catch {
        // Hidden. Nothing on a browse page depends on it.
      }
    })();
    return this.reconciled;
  }

  setEnabled(enabled: boolean): void {
    if (this.wanted() === enabled) return;
    this.wanted.set(enabled);
    this.track();
  }

  setGroup(groupId: string | null): void {
    if (this.groupId() === groupId) return;
    this.wantedGroup.set(groupId);
    this.track();
  }

  /**
   * The matches for these page products, scoped to the chosen group, or `null` while
   * the feature is unavailable. A product with no entry yet is still being read.
   */
  readonly scopedMatches = computed<ReadonlyMap<string, readonly StackMatch[]> | null>(() => {
    if (!this.available()) return null;
    const inScope = this.scopeProductIds();
    const scoped = new Map<string, readonly StackMatch[]>();
    for (const [productId, matches] of this.matchCache()) {
      scoped.set(
        productId,
        matches.filter((m) => inScope.has(m.product.id)),
      );
    }
    return scoped;
  });

  /**
   * Read the matches for the products on a loaded page that have none yet, at most
   * {@link STACK_MATCHES_MAX_IDS} per call. Browser only, and only while available.
   */
  async loadMatches(productIds: readonly string[]): Promise<void> {
    if (!this.isBrowser || !this.available()) return;
    const stack = this.store.stack();
    const known = this.matchCache();
    const missing = [...new Set(productIds)].filter(
      (id) => !known.has(id) && this.inFlight.get(id) !== stack,
    );
    for (let i = 0; i < missing.length; i += STACK_MATCHES_MAX_IDS) {
      const chunk = missing.slice(i, i + STACK_MATCHES_MAX_IDS);
      for (const id of chunk) this.inFlight.set(id, stack);
      try {
        // A3's `GET /api/account/stack/matches`. The ids are the page's products. The
        // answer names stack products, so nothing from it goes to analytics.
        const res = await firstValueFrom(
          this.http.get<StackMatchesResponse>('/api/account/stack/matches', {
            params: new HttpParams().set('product_ids', chunk.join(',')),
          }),
        );
        // The list changed while this was in flight: these name the old list.
        if (this.store.stack() !== stack) return;
        const next = new Map(this.matchCache());
        for (const entry of res.data) next.set(entry.product_id, entry.matches);
        this.matchCache.set(next);
      } catch {
        // No count on those rows. The list itself is unaffected.
      } finally {
        for (const id of chunk) {
          if (this.inFlight.get(id) === stack) this.inFlight.delete(id);
        }
      }
    }
  }

  private track(): void {
    this.analytics.stackFilterChanged({
      enabled: this.wanted(),
      scope: this.scope(),
      ...this.store.counts(),
    });
  }
}
