/**
 * Client for the admin user endpoints (AECI-692 / `ADMIN_PANEL_SPEC.md` §5.8),
 * consumed by `/admin/users` and `/admin/users/:id`. The audit trail read is
 * AECI-693.
 *
 * Mirrors `AdminVendorsApi`: browser-side reads over the SSR Worker's `/api/*`
 * passthrough (service binding). The same-origin requests carry the HttpOnly
 * Supabase session cookie automatically, so the API Worker's `requireAdmin()`
 * authenticates and authorizes them — no token is threaded by hand, and the
 * frontend never decides who is an admin. Only ever called from user actions or
 * `afterNextRender`, never during SSR render (the gate and shell already SSR via
 * `adminSummaryResolver`).
 *
 * **Reads, and one write.** Ban and reinstate are `ReviewerBansApi.ban()` — the
 * client for `PATCH /api/admin/reviewers/:id`, which writes `profiles.banned_at`.
 * Adding a `ban()` here would give that one endpoint two clients and invite a
 * second, subtly different call site. The one write here is `eraseUser()`
 * (AECI-2356), the operator erasure of a banned account, which has no other
 * client.
 */
import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type {
  AdminEraseUserResponse,
  AdminUserAuditQuery,
  AdminUserAuditResponse,
  AdminUserDetail,
  AdminUsersListQuery,
  AdminUsersListResponse,
} from '@aeci/shared';

@Injectable({ providedIn: 'root' })
export class AdminUsersApi {
  private readonly http = inject(HttpClient);

  /** The paginated user list, filters + name/email search. With a search term it
   *  is `POST /api/admin/users/search`, the term in the JSON body: a term can be
   *  an email address, and both Workers log request URLs (AECI-2423). Without one
   *  it is `GET /api/admin/users`. */
  listUsers(
    query: Partial<Record<keyof AdminUsersListQuery, string | number | boolean>> = {},
  ): Promise<AdminUsersListResponse> {
    if (typeof query.search === 'string' && query.search.trim() !== '') {
      return firstValueFrom(
        this.http.post<AdminUsersListResponse>('/api/admin/users/search', query),
      );
    }
    // A blank term is no search; it is dropped, never sent as `?search=`.
    const params = toParams({ ...query, search: undefined });
    return firstValueFrom(this.http.get<AdminUsersListResponse>('/api/admin/users', { params }));
  }

  /** `GET /api/admin/users/:id` — profile, auth account, seat, invites, counts. */
  getUser(id: string): Promise<AdminUserDetail> {
    return firstValueFrom(
      this.http.get<AdminUserDetail>(`/api/admin/users/${encodeURIComponent(id)}`),
    );
  }

  /** `GET /api/admin/users/:id/audit` — one page of the person's audit trail
   *  (AECI-693), for the scope the page has selected. */
  listAudit(id: string, query: Partial<AdminUserAuditQuery> = {}): Promise<AdminUserAuditResponse> {
    return firstValueFrom(
      this.http.get<AdminUserAuditResponse>(`/api/admin/users/${encodeURIComponent(id)}/audit`, {
        params: toParams(query),
      }),
    );
  }

  /** `POST /api/admin/users/:id/erase` — erase a banned account at the person's
   *  request (AECI-2356). `note` records the request and is kept in the audit row. */
  eraseUser(id: string, note: string, email?: string): Promise<AdminEraseUserResponse> {
    return firstValueFrom(
      this.http.post<AdminEraseUserResponse>(`/api/admin/users/${encodeURIComponent(id)}/erase`, {
        note,
        // Only after a `422 ERASURE_ADDRESS_UNKNOWN`: the account has no sign-in record.
        ...(email ? { email } : {}),
      }),
    );
  }
}

function toParams(query: Record<string, string | number | boolean | undefined>): HttpParams {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params = params.set(key, String(value));
  }
  return params;
}
