import { Component, Injectable, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import type {
  AdminMoveIntegrationRequest,
  AdminMoveIntegrationResponse,
  AdminVendorIntegrationRow,
  AdminVendorIntegrationsResponse,
  IntegrationMoveCheckResponse,
  ProductsListResponse,
  RetireIntegrationResponse,
} from '@aeci/shared';

import { AdminRequestsApi } from '../../admin/requests/admin-requests-api';
import { AdminVendorsApi } from '../../admin/vendors/admin-vendors-api';
import {
  ADMIN_RETIRE_FORM_START_OPEN,
  VendorIntegrationsPanel,
} from '../../admin/vendors/vendor-integrations-panel';

/**
 * AECI-1091 — the Integrations tab of `/admin/vendors/:id`, fed synthetic rows
 * through a component-provided fake of {@link AdminVendorsApi}, so the pair rows and
 * the retire dialog can be reviewed, axe-scanned and `impeccable detect`-ed without an
 * admin session (the real route is behind the SSR admin gate).
 *
 * `?retire=<row id>` opens that row's dialog once the list loads. The live evidenced
 * pair is `00000000-0000-4000-8000-000000000502`.
 *
 * AECI-2452: Move runs over the same fake. The product search offers Procore Pay
 * and Sage 300. A move to Sage 300 checks as one promote still writes, so the stop
 * shows too. Any other move checks as lane 2 and moves. The check returns the row's
 * name, so the name field (AECI-2481) starts renamed for the new product.
 *
 * Dev-only, like every `/preview` route: blocked on the public tiers by the SSR Worker
 * (`isPreviewPath`). Writes resolve locally and change nothing.
 */
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PROCORE = { id: uuid(11), slug: 'procore', name: 'Procore' };
const SAGE = { id: uuid(12), slug: 'sage-intacct', name: 'Sage Intacct' };
const AUTODESK = { id: uuid(13), slug: 'autodesk-build', name: 'Autodesk Build' };
const AGAVE = { id: uuid(14), slug: 'agave-erp-sync', name: 'Agave ERP Sync' };
const TS = '2026-09-20T00:00:00.000Z';

const ROWS: readonly AdminVendorIntegrationRow[] = [
  {
    id: uuid(501),
    anchor: 'integration',
    name: 'Agave Sync for Procore',
    source: AGAVE,
    target: PROCORE,
    connector: null,
    connector_powered: false,
    origin: 'aeci',
    claimed_at: TS,
    retired_at: null,
    retired_by: null,
    pair_path: '/products/agave-erp-sync/integrations/procore',
    updated_at: TS,
  },
  {
    id: uuid(502),
    anchor: 'evidenced_pair',
    name: 'Procore and Sage Intacct via Agave',
    source: PROCORE,
    target: SAGE,
    connector: AGAVE,
    connector_powered: true,
    origin: 'aeci',
    claimed_at: TS,
    retired_at: null,
    retired_by: null,
    pair_path: '/products/procore/integrations/sage-intacct',
    updated_at: TS,
  },
  {
    id: uuid(503),
    anchor: 'evidenced_pair',
    name: 'Autodesk Build and Sage Intacct via Agave',
    source: AUTODESK,
    target: SAGE,
    connector: AGAVE,
    connector_powered: true,
    origin: 'aeci',
    claimed_at: TS,
    retired_at: TS,
    retired_by: 'aeci',
    pair_path: '/products/autodesk-build/integrations/sage-intacct',
    updated_at: TS,
  },
];

// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- component-provided preview fake
@Injectable()
class PreviewAdminVendorsApi extends AdminVendorsApi {
  private rows: AdminVendorIntegrationRow[] = ROWS.map((row) => ({ ...row }));

  override async listIntegrations(): Promise<AdminVendorIntegrationsResponse> {
    return { data: this.rows, page: 1, perPage: 100, total: this.rows.length };
  }

  override async setIntegrationRetired(
    integrationId: string,
    mode: 'retire' | 'restore',
  ): Promise<RetireIntegrationResponse> {
    const retiredAt = mode === 'retire' ? '2026-09-23T12:00:00.000Z' : null;
    const retiredBy = mode === 'retire' ? ('aeci' as const) : null;
    this.rows = this.rows.map((row) =>
      row.id === integrationId ? { ...row, retired_at: retiredAt, retired_by: retiredBy } : row,
    );
    return {
      integration: {
        id: integrationId,
        retired_at: retiredAt,
        retired_by: retiredBy,
        updated_at: '2026-09-23T12:00:00.000Z',
      },
      withdrawn_contest_ids: [],
    };
  }

  override async checkIntegrationMove(
    integrationId: string,
    _fromProductId: string,
    toProductId: string,
  ): Promise<IntegrationMoveCheckResponse> {
    // AECI-2481: the row's name, so the dialog's name field and its hint show.
    const row = this.rows.find((r) => r.id === integrationId);
    return {
      lane: 2,
      reason: 'items_cleared',
      status: {
        promote_writable: toProductId === SAGE_300.id,
        name: row?.name ?? null,
        name_locked: false,
      } as IntegrationMoveCheckResponse['status'],
      outcome: {
        kept: [
          { item: 'record', count: null },
          { item: 'data_flows', count: 6 },
          { item: 'owner_confirmations', count: 6 },
        ],
        cleared: [
          { item: 'other_confirmations', count: 2 },
          { item: 'open_threads', count: 1 },
        ],
        rekeyed: [{ item: 'pair_address', count: null }],
      },
    };
  }

  override async moveIntegration(
    integrationId: string,
    body: AdminMoveIntegrationRequest,
  ): Promise<AdminMoveIntegrationResponse> {
    const row = this.rows.find((r) => r.id === integrationId)!;
    const to = body.to_product_id === PROCORE_PAY.id ? PROCORE_PAY : SAGE_300;
    const source = row.source.id === body.from_product_id ? to : row.source;
    const target = row.target.id === body.from_product_id ? to : row.target;
    this.rows = this.rows.map((r) => (r.id === integrationId ? { ...r, source, target } : r));
    return {
      integration: {
        id: integrationId,
        anchor: row.anchor,
        lane: 2,
        from_product_id: body.from_product_id,
        to_product_id: body.to_product_id,
        products: { a: source, b: target },
        frame_reversed: false,
        same_company: false,
        updated_at: '2026-12-09T12:00:00.000Z',
        pair_path: `/products/${source.slug}/integrations/${target.slug}`,
        previous_pair_path: row.pair_path ?? '',
        closed_thread_ids: [],
      },
      outcome: { kept: [], cleared: [], rekeyed: [] },
    };
  }
}

const PROCORE_PAY = { id: uuid(15), slug: 'procore-pay', name: 'Procore Pay' };
const SAGE_300 = { id: uuid(16), slug: 'sage-300', name: 'Sage 300' };

// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- component-provided preview fake
@Injectable()
class PreviewAdminRequestsApi extends AdminRequestsApi {
  override async searchProducts(query: string, perPage = 8): Promise<ProductsListResponse> {
    const needle = query.trim().toLowerCase();
    const data = [PROCORE_PAY, SAGE_300]
      .filter((p) => p.name.toLowerCase().includes(needle))
      .map((p) => ({ ...p, logo_url: null, vendor: null }));
    return {
      data: data as unknown as ProductsListResponse['data'],
      total: data.length,
      page: 1,
      perPage,
    };
  }
}

@Component({
  selector: 'aec-admin-vendor-integrations-preview',
  imports: [VendorIntegrationsPanel],
  providers: [
    { provide: AdminVendorsApi, useClass: PreviewAdminVendorsApi },
    { provide: AdminRequestsApi, useClass: PreviewAdminRequestsApi },
    {
      provide: ADMIN_RETIRE_FORM_START_OPEN,
      useFactory: () => inject(ActivatedRoute).snapshot.queryParamMap.get('retire'),
    },
  ],
  template: `
    <main class="mx-auto max-w-5xl px-6 py-10">
      <h1 class="font-display text-2xl font-semibold text-(--text-primary)">Agave</h1>
      <p class="sr-only" aria-live="polite">{{ announced() }}</p>
      <aec-vendor-integrations-panel
        vendorId="00000000-0000-4000-8000-000000000010"
        (announce)="announced.set($event)"
      />
    </main>
  `,
})
export class AdminVendorIntegrationsPreview {
  protected readonly announced = signal('');
}
