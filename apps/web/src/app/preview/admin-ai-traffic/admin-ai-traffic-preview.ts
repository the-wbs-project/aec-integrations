import { Component, Injectable, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import type { AdminAiTrafficQuery, AdminAiTrafficResponse } from '@aeci/shared';

import { AdminAiTrafficApi } from '../../admin/ai-traffic/admin-ai-traffic-api';
import { AdminAiTraffic } from '../../admin/ai-traffic/ai-traffic';
import { aiTrafficFixture } from './admin-ai-traffic-fixtures';

/** `?state=default|empty|failed|loading`, read once: change it with a page load. */
// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- component-provided preview fake
@Injectable()
class PreviewAdminAiTrafficApi extends AdminAiTrafficApi {
  private readonly state = inject(ActivatedRoute).snapshot.queryParamMap.get('state');

  override async read(query: AdminAiTrafficQuery): Promise<AdminAiTrafficResponse> {
    if (this.state === 'failed') throw new Error('preview');
    if (this.state === 'loading') return new Promise(() => undefined);
    return aiTrafficFixture(query, this.state === 'empty');
  }
}

/** AECI-2544: `/admin/ai-traffic` over fixtures, for review without an admin session.
 *  Dev-only, like every `/preview` route. */
@Component({
  selector: 'app-admin-ai-traffic-preview',
  imports: [AdminAiTraffic],
  providers: [{ provide: AdminAiTrafficApi, useClass: PreviewAdminAiTrafficApi }],
  template: `
    <div class="mx-auto max-w-7xl px-6 py-10">
      <h1 class="mb-6 text-(--text-primary)" i18n="@@preview.adminAiTraffic.heading">
        Admin: AI traffic (preview)
      </h1>
      <aec-admin-ai-traffic />
    </div>
  `,
})
export class AdminAiTrafficPreview {}
