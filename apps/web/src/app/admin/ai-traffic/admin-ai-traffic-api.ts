import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type { AdminAiTrafficQuery, AdminAiTrafficResponse } from '@aeci/shared';

/** Client for `GET /api/admin/traffic/ai` (AECI-2544, `API_CONTRACTS.md` §6.10). Browser
 *  only, like `AdminTrafficApi`: the session cookie authenticates it. */
@Injectable({ providedIn: 'root' })
export class AdminAiTrafficApi {
  private readonly http = inject(HttpClient);

  read(query: AdminAiTrafficQuery): Promise<AdminAiTrafficResponse> {
    const params = new HttpParams().set('from', query.from).set('to', query.to);
    return firstValueFrom(
      this.http.get<AdminAiTrafficResponse>('/api/admin/traffic/ai', { params }),
    );
  }
}
