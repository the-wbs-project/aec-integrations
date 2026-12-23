/**
 * Client for the admin MCP consent endpoints (AECI-2574, ADR 0064). Same-origin requests
 * over the SSR Worker's `/api/*` passthrough carry the session cookie and the OAuth
 * binding cookie, so `requireAdmin()` decides who may call them. Only ever called from
 * `afterNextRender` or a user action.
 */
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type {
  AdminOAuthConsentDecision,
  AdminOAuthConsentResult,
  AdminOAuthConsentView,
} from '@aeci/shared';

@Injectable({ providedIn: 'root' })
export class AdminOAuthApi {
  private readonly http = inject(HttpClient);

  view(handle: string): Promise<AdminOAuthConsentView> {
    return firstValueFrom(
      this.http.get<AdminOAuthConsentView>('/api/admin/oauth/consent', { params: { handle } }),
    );
  }

  decide(body: AdminOAuthConsentDecision): Promise<AdminOAuthConsentResult> {
    return firstValueFrom(
      this.http.post<AdminOAuthConsentResult>('/api/admin/oauth/consent', body),
    );
  }
}
