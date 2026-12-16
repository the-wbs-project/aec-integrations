import { HttpErrorResponse } from '@angular/common/http';
import { Component, Injectable } from '@angular/core';

import type {
  AdminIntegrationMoveRequest,
  DecideMoveRequest,
  ListAdminMoveRequestsQuery,
  ListAdminMoveRequestsResponse,
} from '@aeci/shared';

import { AdminRequestsApi } from '../../admin/requests/admin-requests-api';
import { MoveRequestQueue } from '../../admin/requests/move-request-queue';

/**
 * AECI-2452: the "Move requests" section of `/admin/requests`, fed synthetic rows
 * through a component-provided fake of {@link AdminRequestsApi}, so "Move it", its
 * required reason, the internal note and the stale notice can be reviewed and
 * axe-scanned without an admin session (`ADMIN_PANEL_SPEC.md` §5.17c).
 *
 * Dev-only, like every `/preview` route: blocked on the public tiers by the SSR
 * Worker (`isPreviewPath`). Decisions resolve locally and write nothing. The row on
 * Sage 300 answers `409 INTEGRATION_MOVE_PROMOTE_WRITABLE`, so that message shows too.
 */
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const PROCORE = { id: uuid(11), slug: 'procore', name: 'Procore' };
const PPF = {
  id: uuid(12),
  slug: 'procore-project-financials',
  name: 'Procore Project Financials',
};
const SAGE = { id: uuid(13), slug: 'sage-300', name: 'Sage 300' };
const SAGE_INTACCT = { id: uuid(14), slug: 'sage-intacct', name: 'Sage Intacct' };
const RIVETS = { id: uuid(21), slug: 'rivets-sync', name: 'Rivets Sync' };

function request(
  over: Partial<AdminIntegrationMoveRequest> & { id: string },
): AdminIntegrationMoveRequest {
  return {
    integration_id: uuid(500),
    anchor: 'integration',
    integration_name: 'Procore Project Financials for Sage 300',
    from_product: PPF,
    to_product: PROCORE,
    unchanged_product: SAGE,
    reason_code: 'not_owner',
    note: 'This integration is on the Procore platform, not the financials module.',
    status: 'open',
    decision_reason: null,
    decided_at: null,
    pair_path: '/products/procore-project-financials/integrations/sage-300',
    created_at: '2026-12-02T09:00:00.000Z',
    updated_at: '2026-12-02T09:00:00.000Z',
    vendor: { id: uuid(31), slug: 'sage', name: 'Sage' },
    owner: { id: uuid(32), slug: 'procore-technologies', name: 'Procore Technologies' },
    connector: null,
    stale_reason: null,
    name_locked: false,
    ...over,
  };
}

const REQUESTS: readonly AdminIntegrationMoveRequest[] = [
  request({ id: uuid(7201) }),
  request({
    id: uuid(7202),
    integration_id: uuid(501),
    anchor: 'evidenced_pair',
    integration_name: 'Rivets Sync for Sage Intacct',
    from_product: SAGE,
    to_product: SAGE_INTACCT,
    unchanged_product: PROCORE,
    reason_code: 'company_change',
    note: null,
    connector: RIVETS,
    owner: { id: uuid(33), slug: 'rivets', name: 'Rivets' },
    created_at: '2026-12-01T09:00:00.000Z',
  }),
  request({
    id: uuid(7203),
    integration_id: uuid(502),
    integration_name: 'Procore for Sage 300',
    reason_code: 'connector_delivered',
    note: null,
    stale_reason: 'endpoint_changed',
    created_at: '2026-11-28T09:00:00.000Z',
  }),
  request({
    id: uuid(7204),
    status: 'moved',
    decision_reason: 'The integration belongs on the platform.',
    decided_at: '2026-11-20T09:00:00.000Z',
  }),
  request({
    id: uuid(7205),
    status: 'declined',
    decision_reason: 'The module is the product this integration reads from.',
    decided_at: '2026-11-19T09:00:00.000Z',
  }),
];

// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- component-provided preview fake
@Injectable()
class PreviewAdminRequestsApi extends AdminRequestsApi {
  override async listMoveRequests(
    query: Partial<ListAdminMoveRequestsQuery> = {},
  ): Promise<ListAdminMoveRequestsResponse> {
    const rows = REQUESTS.filter((r) => r.status === (query.status ?? 'open'));
    return { data: structuredClone([...rows]), page: 1, perPage: 100, total: rows.length };
  }

  override async decideMoveRequest(
    id: string,
    input: DecideMoveRequest,
  ): Promise<AdminIntegrationMoveRequest> {
    const row = REQUESTS.find((r) => r.id === id) ?? request({ id });
    if (input.action === 'move' && row.from_product?.id === SAGE.id) {
      throw new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'INTEGRATION_MOVE_PROMOTE_WRITABLE', message: 'Promote' } },
      });
    }
    return {
      ...row,
      status: input.action === 'move' ? 'moved' : 'declined',
      decision_reason: input.reason,
      decided_at: '2026-12-09T09:00:00.000Z',
    };
  }
}

@Component({
  selector: 'app-admin-move-requests-preview',
  imports: [MoveRequestQueue],
  providers: [{ provide: AdminRequestsApi, useClass: PreviewAdminRequestsApi }],
  template: `
    <div class="mx-auto max-w-5xl px-6 py-10">
      <h1
        class="mb-6 text-2xl font-bold text-(--text-primary)"
        i18n="@@preview.adminMoveRequests.heading"
      >
        Admin: move requests (preview)
      </h1>
      <aec-move-request-queue />
    </div>
  `,
})
export class AdminMoveRequestsPreview {}
