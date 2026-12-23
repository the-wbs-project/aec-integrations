import { Component, Injectable, inject, input } from '@angular/core';

import type { SearchConsolePullsResponse } from '@aeci/shared';

import { AdminSeoApi } from '../../admin/seo/admin-seo.api';
import { SeoPullsPanel } from '../../admin/seo/seo-pulls-panel';
import {
  FRESH,
  GAPS,
  HEALTHY,
  NOT_CONFIGURED,
  NOT_CONFIGURED_COPY,
  STALE_FAILED,
} from './seo-pulls.fixtures';

type StateName =
  | 'gaps'
  | 'healthy'
  | 'stale-failed'
  | 'fresh'
  | 'not-configured'
  | 'not-configured-copy'
  | 'loading'
  | 'load-failed';

const ANSWERS: Readonly<Record<StateName, () => Promise<SearchConsolePullsResponse>>> = {
  gaps: async () => GAPS,
  healthy: async () => HEALTHY,
  'stale-failed': async () => STALE_FAILED,
  fresh: async () => FRESH,
  'not-configured': async () => NOT_CONFIGURED,
  'not-configured-copy': async () => NOT_CONFIGURED_COPY,
  loading: () => new Promise(() => undefined),
  'load-failed': async () => {
    throw new Error('preview: failed load');
  },
};

// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- component-provided preview fake
@Injectable()
class StatePullsApi extends AdminSeoApi {
  /** Set by the state block below, before the panel's first read after render. */
  state: () => StateName = () => 'loading';

  override searchConsolePulls(): Promise<SearchConsolePullsResponse> {
    return ANSWERS[this.state()]();
  }
}

@Component({
  selector: 'app-admin-seo-pulls-state',
  imports: [SeoPullsPanel],
  providers: [StatePullsApi, { provide: AdminSeoApi, useExisting: StatePullsApi }],
  template: `<aec-seo-pulls-panel [idPrefix]="'preview-' + state()" />`,
  host: { '[attr.data-state]': 'state()', class: 'block' },
})
class PullsState {
  private readonly api = inject(StatePullsApi);
  readonly state = input.required<StateName>();

  constructor() {
    this.api.state = this.state;
  }
}

/**
 * AECI-936. Panel 4 of `/admin/seo`, once per state, over component-provided fakes of
 * {@link AdminSeoApi}, so each can be reviewed, axe-scanned and `impeccable detect`-ed
 * without an admin session or a Google key. Dev-only, like every `/preview` route:
 * the SSR Worker blocks it on the public tiers (`isPreviewPath`). Each state's block
 * carries `data-state`, so a screenshot can target it.
 */
@Component({
  selector: 'app-admin-seo-pulls-preview',
  imports: [PullsState],
  host: { class: 'aec-charts block' },
  template: `
    <div class="mx-auto max-w-7xl px-6 py-10">
      <h1 class="text-2xl font-bold text-(--text-primary)" i18n="@@preview.adminSeoPulls.heading">
        Admin: Google pull status (preview)
      </h1>
      <h2
        class="mt-2 mb-10 text-t-16 text-(--text-secondary)"
        i18n="@@preview.adminSeoPulls.states"
      >
        Every state of the panel
      </h2>
      <div class="space-y-20">
        @for (s of states; track s) {
          <app-admin-seo-pulls-state [state]="s" />
        }
      </div>
    </div>
  `,
})
export class AdminSeoPullsPreview {
  protected readonly states = Object.keys(ANSWERS) as StateName[];
}
