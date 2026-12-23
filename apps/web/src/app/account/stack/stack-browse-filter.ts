import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import {
  Injectable,
  LOCALE_ID,
  PLATFORM_ID,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';

import { firstValueFrom } from 'rxjs';

import {
  STACK_MATCHES_MAX_IDS,
  type StackGroupMatch,
  type StackMatch,
  type StackMatchesResponse,
} from '@aeci/shared';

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
  /**
   * The scope, for the list and the counts: `{ group_ids }` when groups are ticked, plus
   * `group_match: 'all'` when two or more are and "all" is chosen. Empty for the whole
   * stack. Never a label (§5).
   */
  readonly params: Readonly<Record<string, string>>;
  /**
   * For the list only: `{ stack_sort: 'matches' }` while "Most matches with my stack" is
   * the sort (AECI-2564), else empty. An order never changes a count, so the sidebar's
   * counts never read it.
   */
  readonly listParams: Readonly<Record<string, string>>;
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
 * The sort control's value for "Most matches with my stack" (AECI-2564). The toolbar's
 * own key only: it is never a `?sort=` value, and a URL carrying it is not one of the
 * page's sorts, so the page falls back to its default (`PRODUCT_VALID_SORTS`).
 */
export const STACK_MATCHES_SORT = 'stack_matches';

/** How many ticked groups a scope phrase names before it says "and N more groups". */
const NAMED_GROUPS = 3;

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
 * The on/off state, the ticked groups, "any" or "all", and the "Most matches with my
 * stack" sort (AECI-2564) live in this root service, in memory, for the browser tab.
 * They are never in the page URL (§15 ruling 7), never in storage, and never on the
 * server. They follow the reader from `/products` to a taxonomy page and back, so Back
 * to a filtered list shows it filtered. A reload starts off.
 *
 * ── SCOPE (AECI-2564) ─────────────────────────────────────────────────────
 * No group ticked is the whole stack. One is that group. Two or more match "any" of
 * them (the default) or "all" of them. "All" goes back to "any" whenever fewer than
 * two are ticked. A ticked group that is deleted, or loses its last listed product,
 * drops out of the scope by itself: it is no longer one of {@link scopeOptions}.
 *
 * A ticked group always means the filter is on (AECI-2681). Ticking one turns the
 * filter on. Turning it off, from any control, unticks every group and drops "all" and
 * the sort. So no group control ever looks chosen while it does nothing.
 *
 * ── CACHE NEUTRAL ─────────────────────────────────────────────────────────
 * Browser only. During SSR the store never loads, so {@link available} is false, the
 * list reads `GET /api/products`, and the cached HTML is the same for every reader
 * (`CACHE_STRATEGY.md` §6.1). Everything here appears after hydration.
 *
 * ── PRIVACY ───────────────────────────────────────────────────────────────
 * The groups go to the API by id only. Analytics get on/off, whole stack, one group or
 * several, and the list's counts: never a product id, a group id, a label, "any" or
 * "all", or the sort (§4.4, §5).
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

  private readonly locale = inject(LOCALE_ID);

  private readonly wanted = signal(false);
  /** The ticked group ids, as the reader ticked them. May name a deleted group. */
  private readonly wantedGroups = signal<readonly string[]>([]);
  private readonly wantedSort = signal(false);
  private readonly wantedMatch = signal<StackGroupMatch>('any');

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

  /**
   * The groups the reader can scope to, in their own order: each with at least one
   * listed product, because a group of only unlisted products matches nothing. So an
   * empty group is never offered, and "all" can never be emptied by one.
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

  /** The ticked groups that are still offered, in the reader's own order. */
  private readonly tickedOptions = computed<readonly StackScopeOption[]>(() => {
    const ticked = new Set(this.wantedGroups());
    return this.scopeOptions().filter((option) => ticked.has(option.id));
  });

  /** The ticked group ids in the reader's order. Empty for the whole stack. */
  readonly groupIds = computed<readonly string[]>(
    () => this.tickedOptions().map((option) => option.id),
    { equal: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) },
  );

  /**
   * "Any" or "all" of the ticked groups: "any" with fewer than two. The choice goes
   * back to "any" each time the ticked count crosses two ({@link setGroupTicked}), so
   * it shows as "any" whenever a second group is ticked.
   */
  readonly match = computed<StackGroupMatch>(() =>
    this.groupIds().length >= 2 ? this.wantedMatch() : 'any',
  );

  /** Whole stack, one group or several: the row line's wording and analytics. */
  readonly scope = computed<StackFilterScope>(() => {
    const n = this.groupIds().length;
    return n === 0 ? 'stack' : n === 1 ? 'group' : 'groups';
  });

  /**
   * The scope in words, for the count line and the zero-results message, or `null` for
   * the whole stack ("your stack"). One group is its label. Several are joined in the
   * reader's language: "Field tools or Office" for "any", "both Field tools and
   * Office" or "all of A, B, and C" for "all". Past three it names three and says how
   * many more. The labels are the reader's own, on their own screen.
   */
  readonly scopePhrase = computed<string | null>(() => {
    const labels = this.tickedOptions().map((option) => option.label);
    if (labels.length === 0) return null;
    if (labels.length === 1) return labels[0]!;
    const all = this.match() === 'all';
    if (all && labels.length === 2) {
      return $localize`:@@myStack.scope.both:both ${labels[0]}:FIRST: and ${labels[1]}:SECOND:`;
    }
    const named = labels.slice(0, NAMED_GROUPS);
    const more = labels.length - named.length;
    if (more === 1) named.push($localize`:@@myStack.scope.oneMore:1 more group`);
    if (more > 1) named.push($localize`:@@myStack.scope.more:${more}:COUNT: more groups`);
    const list = new Intl.ListFormat(this.locale, {
      style: 'long',
      type: all ? 'conjunction' : 'disjunction',
    }).format(named);
    return all ? $localize`:@@myStack.scope.allOf:all of ${list}:LIST:` : list;
  });

  /** True while the filter is on and can apply. */
  readonly active = computed(() => this.available() && this.wanted());

  /**
   * True while "Most matches with my stack" is the sort (AECI-2564). Only with the
   * filter on: off, the page's sort is the URL's again.
   */
  readonly sortByMatches = computed(() => this.active() && this.wantedSort());

  /**
   * The listed product ids the match count counts: the whole stack, or the union of the
   * ticked groups. With "all" too: a row's list names every product it works with in
   * the ticked groups, and the server keeps only rows with one in each.
   */
  readonly scopeProductIds = computed<ReadonlySet<string>>(() => {
    const groupIds = new Set(this.groupIds());
    if (groupIds.size === 0) return this.store.listedProductIds();
    return new Set(
      this.store
        .items()
        .filter(
          (item) => item.product.listed && item.group_id !== null && groupIds.has(item.group_id),
        )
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
  private readonly scopeRevision = linkedSignal<string, number>({
    source: this.scopeKey,
    computation: (_key, previous) => (previous === undefined ? 0 : previous.value + 1),
  });

  /** Reads repeated after the browser repaired the session (AECI-2681). */
  private readonly sessionRetries = signal(0);
  /** Goes up when the list and the counts must be read again. Never goes down. */
  private readonly revision = computed(() => this.scopeRevision() + this.sessionRetries());

  /** The stack endpoints while the filter is on, else `null` (the public API). */
  readonly request = computed<StackBrowseRequest | null>(() => {
    if (!this.active()) return null;
    const groupIds = this.groupIds();
    const params: Record<string, string> = {};
    if (groupIds.length > 0) params['group_ids'] = groupIds.join(',');
    if (groupIds.length >= 2 && this.match() === 'all') params['group_match'] = 'all';
    const listParams: Record<string, string> = {};
    if (this.sortByMatches()) listParams['stack_sort'] = 'matches';
    return {
      listPath: STACK_LIST_PATH,
      facetsPath: STACK_FACETS_PATH,
      params,
      listParams,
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
    // The groups, "any" or "all" and the sort belong to the filter. Off, none is left
    // looking chosen with no effect (AECI-2681), and on again starts from the whole
    // stack and the URL's sort.
    if (!enabled) {
      this.wantedGroups.set([]);
      this.wantedMatch.set('any');
      this.wantedSort.set(false);
    }
    this.track();
  }

  /**
   * Tick or untick one group (AECI-2564). Ticking one turns the filter on (AECI-2681).
   * Unticking the last one leaves it on, matching the whole stack.
   */
  setGroupTicked(groupId: string, ticked: boolean): void {
    const now = this.groupIds();
    if (now.includes(groupId) === ticked) return;
    const next = ticked ? [...now, groupId] : now.filter((id) => id !== groupId);
    // Crossing two, either way, starts the choice over at "any". A group deleted
    // elsewhere can leave one ticked without passing here, so the way back up resets too.
    if (now.length >= 2 !== next.length >= 2) this.wantedMatch.set('any');
    this.wantedGroups.set(next);
    if (ticked) this.wanted.set(true);
    this.track();
  }

  /** "Any" or "all" of the ticked groups. Only with two or more ticked, so the filter is on. */
  setMatch(match: StackGroupMatch): void {
    if (this.groupIds().length < 2) return;
    this.wantedMatch.set(match);
  }

  /** Turn "Most matches with my stack" on or off. Only while the filter is on. */
  setSortByMatches(on: boolean): void {
    if (on && !this.active()) return;
    this.wantedSort.set(on);
  }

  /** True while a `401` on the filtered list is being looked into (AECI-2681). */
  readonly checkingSession = signal(false);

  /**
   * True when the filter is on and the reader's session is over. The browse pages then
   * show `aec-stack-session-ended` in place of "Couldn't load products" (AECI-2681).
   */
  readonly sessionEnded = computed(() => this.active() && this.store.sessionEnded());

  /**
   * The filtered list failed. Acts once per failure, and only for two answers:
   *
   *  - `404`: a ticked group is gone (deleted in another tab), or the tier's switch went
   *    off. Read the reader's list again, so the gone group drops out of the scope and
   *    the list reads again without it, or the feature hides (AECI-2564).
   *  - `401`: the store's session rule (`MyStackStore.withSession`). A session the
   *    browser can repair reads the list once more. Otherwise {@link sessionEnded}.
   */
  recoverFromError(error: unknown): void {
    if (!this.active() || !(error instanceof HttpErrorResponse)) return;
    if (error.status !== 404 && error.status !== 401) return;
    if (this.recovered.has(error)) return;
    this.recovered.add(error);
    if (error.status === 404) void this.store.load(true);
    else void this.recoverSession();
  }
  private readonly recovered = new WeakSet<object>();

  /** The list answered: a later `401` may try the session repair again. */
  listAnswered(): void {
    this.sessionRetried = false;
  }
  /** True from a repaired session's one retry until a list answers. Stops a `401` loop. */
  private sessionRetried = false;

  private async recoverSession(): Promise<void> {
    this.checkingSession.set(true);
    try {
      // Reading the reader's own list runs the session rule, and never throws.
      await this.store.load(true);
      if (this.store.sessionEnded() || this.sessionRetried) return;
      this.sessionRetried = true;
      this.sessionRetries.update((n) => n + 1);
    } finally {
      this.checkingSession.set(false);
    }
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
