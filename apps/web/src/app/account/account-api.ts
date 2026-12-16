/**
 * Client for the account endpoints (AECI-202 / Phase 5.11). The signed-in
 * user's own account surface: read identity, update the display name, and the
 * GDPR delete.
 *
 * Like `RequestsApi`, these are browser-side mutations/reads over the SSR
 * Worker's `/api/*` proxy (service binding). The same-origin requests carry the
 * HttpOnly Supabase session cookie automatically, so the API Worker's
 * `requireAuth()` authenticates them — no token is threaded by hand. Only ever
 * called from user actions / `afterNextRender`, never during SSR render.
 */
import { HttpClient, HttpParams, type HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type {
  AcceptTermsResponse,
  TermsPendingResponse,
  AccountProfileResponse,
  AccountReview,
  AccountReviewsQuery,
  AccountReviewsResponse,
  CategoriesListResponse,
  DeleteAccountResponse,
  LinkRef,
  MyStackResponse,
  ProductsListResponse,
  StackExportFormat,
  StackMatchesResponse,
  SubmitReviewUpdateInput,
  SubmitReviewUpdateResponse,
  UpdateAccountInput,
} from '@aeci/shared';

@Injectable({ providedIn: 'root' })
export class AccountApi {
  private readonly http = inject(HttpClient);

  /** Read the caller's identity (`email` read-only from the session, display name). */
  getProfile(): Promise<AccountProfileResponse> {
    return firstValueFrom(this.http.get<AccountProfileResponse>('/api/account'));
  }

  /** Update the editable profile fields (display name, remembered listing view).
   *  Present-key semantics: omitted fields are left unchanged, so the listing
   *  toggle patches `listing_view_preference` alone. */
  updateProfile(input: UpdateAccountInput): Promise<AccountProfileResponse> {
    return firstValueFrom(this.http.patch<AccountProfileResponse>('/api/account', input));
  }

  /** The audience vocabulary for the "About you" picker (AECI-1296): the public
   *  `GET /api/audiences` list, narrowed to `{ id, name, slug }`. Browser-only,
   *  like every other call here. */
  async listAudiences(): Promise<LinkRef[]> {
    const res = await firstValueFrom(this.http.get<CategoriesListResponse>('/api/audiences'));
    return res.data.map(({ id, name, slug }) => ({ id, name, slug }));
  }

  /** AECI-1637: what `/auth/terms` shows, the version waiting for this account's tick with
   *  its date, summary and the version that applies until then. `pending: null` when none. */
  getTermsPending(): Promise<TermsPendingResponse> {
    return firstValueFrom(this.http.get<TermsPendingResponse>('/api/auth/terms/pending'));
  }

  /** AECI-1637 (ruling 53): the reader ticked the box on `/auth/terms` for this Terms
   *  version. `422 LEGAL_ACCEPTANCE_NOT_PENDING` when it no longer waits for them. */
  acceptTerms(version: string): Promise<AcceptTermsResponse> {
    return firstValueFrom(
      this.http.post<AcceptTermsResponse>('/api/auth/terms/accept', { version, accepted: true }),
    );
  }

  /** Right-to-erasure: anonymizes the caller's reviews, deletes their profile +
   *  auth user. The caller signs out + redirects on success. */
  deleteAccount(): Promise<DeleteAccountResponse> {
    return firstValueFrom(this.http.delete<DeleteAccountResponse>('/api/account'));
  }

  /** List the caller's own reviews (all statuses), newest-first, page-based
   *  (AECI-225). Scope is server-set to the session — no reviewer id is sent.
   *  An optional `product_id` narrows the list to one product (AECI-260). */
  listReviews(query?: Partial<AccountReviewsQuery>): Promise<AccountReviewsResponse> {
    const params: Record<string, string> = {};
    if (query?.page != null) params['page'] = String(query.page);
    if (query?.perPage != null) params['perPage'] = String(query.perPage);
    if (query?.product_id != null) params['product_id'] = query.product_id;
    return firstValueFrom(
      this.http.get<AccountReviewsResponse>('/api/account/reviews', { params }),
    );
  }

  /** Add an update to one of the caller's own approved reviews (AECI-1613). The
   *  update starts `pending` and shows on the product page once AECi approves it.
   *  Send both ratings to re-rate, or neither. */
  submitReviewUpdate(
    reviewId: string,
    input: SubmitReviewUpdateInput,
  ): Promise<SubmitReviewUpdateResponse> {
    return firstValueFrom(
      this.http.post<SubmitReviewUpdateResponse>(
        `/api/account/reviews/${encodeURIComponent(reviewId)}/updates`,
        input,
      ),
    );
  }

  // ─── My stack (AECI-2218, `docs/MY_STACK_SPEC.md`, `API_CONTRACTS.md` §6.8a) ───
  //
  // Every route is under `requireAuth()` and reads the owner from the session, so no
  // profile id is ever sent. Every write answers with the whole list. A `404` on any
  // of them means the release switch `MY_STACK_ENABLED` is off, so callers hide the
  // feature (`MyStackStore`).

  /** The caller's whole list, groups and settings. */
  getStack(): Promise<MyStackResponse> {
    return firstValueFrom(this.http.get<MyStackResponse>('/api/account/stack'));
  }

  /** Save a product, into a group or into "no group" (`groupId` null). */
  addStackItem(productId: string, groupId: string | null = null): Promise<MyStackResponse> {
    return firstValueFrom(
      this.http.post<MyStackResponse>('/api/account/stack/items', {
        product_id: productId,
        group_id: groupId,
      }),
    );
  }

  /** Move a saved item to another group, or to "no group" (`groupId` null). */
  moveStackItem(itemId: string, groupId: string | null): Promise<MyStackResponse> {
    return firstValueFrom(
      this.http.patch<MyStackResponse>(`/api/account/stack/items/${encodeURIComponent(itemId)}`, {
        group_id: groupId,
      }),
    );
  }

  /** Remove one saved item. */
  removeStackItem(itemId: string): Promise<MyStackResponse> {
    return firstValueFrom(
      this.http.delete<MyStackResponse>(`/api/account/stack/items/${encodeURIComponent(itemId)}`),
    );
  }

  /** Add a group at the end. */
  createStackGroup(label: string): Promise<MyStackResponse> {
    return firstValueFrom(this.http.post<MyStackResponse>('/api/account/stack/groups', { label }));
  }

  /** Rename a group. */
  renameStackGroup(groupId: string, label: string): Promise<MyStackResponse> {
    return firstValueFrom(
      this.http.patch<MyStackResponse>(`/api/account/stack/groups/${encodeURIComponent(groupId)}`, {
        label,
      }),
    );
  }

  /** Delete a group. Its products move to "no group". */
  deleteStackGroup(groupId: string): Promise<MyStackResponse> {
    return firstValueFrom(
      this.http.delete<MyStackResponse>(`/api/account/stack/groups/${encodeURIComponent(groupId)}`),
    );
  }

  /** Put the groups in a new order. `groupIds` holds each of the caller's groups once. */
  reorderStackGroups(groupIds: readonly string[]): Promise<MyStackResponse> {
    return firstValueFrom(
      this.http.put<MyStackResponse>('/api/account/stack/groups/order', { group_ids: groupIds }),
    );
  }

  /** Delete the whole list: every item and group. */
  deleteStack(): Promise<MyStackResponse> {
    return firstValueFrom(this.http.delete<MyStackResponse>('/api/account/stack'));
  }

  /** Record that the first-save notice was shown (§6). A later call writes nothing. */
  markStackNoticeSeen(): Promise<MyStackResponse> {
    return firstValueFrom(this.http.post<MyStackResponse>('/api/account/stack/notice-seen', {}));
  }

  /** The "Leave my stack out of vendor totals" switch (§6). */
  updateStackSettings(excludedFromTotals: boolean): Promise<MyStackResponse> {
    return firstValueFrom(
      this.http.patch<MyStackResponse>('/api/account/stack/settings', {
        excluded_from_totals: excludedFromTotals,
      }),
    );
  }

  /** For each product id, the stack products it integrates with (§13, AECI-2217). The
   *  stack page asks about its own products for "Works with N others" (AECI-2507). At
   *  most `STACK_MATCHES_MAX_IDS` ids per call. */
  getStackMatches(productIds: readonly string[]): Promise<StackMatchesResponse> {
    const params = new HttpParams().set('product_ids', productIds.join(','));
    return firstValueFrom(
      this.http.get<StackMatchesResponse>('/api/account/stack/matches', { params }),
    );
  }

  /**
   * "Download my stack" (§4.7), fetched in script (AECI-2551): the body as a `Blob`,
   * with the headers, so the page reads the API's file name and can tell a failure from
   * a file. A plain link saved an error body as the file when the session had ended.
   */
  downloadStack(format: StackExportFormat): Promise<HttpResponse<Blob>> {
    return firstValueFrom(
      this.http.get('/api/account/stack/export', {
        params: { format },
        observe: 'response',
        responseType: 'blob',
      }),
    );
  }

  /** Catalog products by name, for the My stack add box. The public `GET /api/products`
   *  with `sort=name_prefix` (AECI-2501): names that start with the text first, then names
   *  that contain it, each A to Z. The portal's pickers keep `sort=name`. */
  searchProducts(query: string, perPage = 8): Promise<ProductsListResponse> {
    const params = new HttpParams()
      .set('search', query)
      .set('perPage', String(perPage))
      .set('sort', 'name_prefix');
    return firstValueFrom(this.http.get<ProductsListResponse>('/api/products', { params }));
  }

  /** In-flight `findMyReviewForProduct` probes, keyed by product id, so the two
   *  `aec-review-cta` instances on a product page (hero + Reviews section) share
   *  one request instead of each firing its own after hydration. The entry is
   *  cleared on settle, so a later visit still re-checks fresh state. */
  private readonly pendingReviewProbes = new Map<string, Promise<AccountReview | null>>();

  /** The caller's own review for a single product, or `null` if none exists
   *  (AECI-260). Drives the "you've already reviewed this" prevention UX on the
   *  detail-page CTA + the review-form guard. Server-scoped to the session, so
   *  no reviewer id is sent; `perPage: 1` keeps it cheap. Concurrent calls for
   *  the same product are coalesced onto a single in-flight request. */
  findMyReviewForProduct(productId: string): Promise<AccountReview | null> {
    const pending = this.pendingReviewProbes.get(productId);
    if (pending) return pending;
    const probe = this.listReviews({ product_id: productId, perPage: 1 })
      .then((r) => r.data[0] ?? null)
      .finally(() => this.pendingReviewProbes.delete(productId));
    this.pendingReviewProbes.set(productId, probe);
    return probe;
  }
}
