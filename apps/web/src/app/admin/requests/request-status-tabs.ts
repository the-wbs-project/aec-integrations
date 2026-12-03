import { Component, input, output } from '@angular/core';

import { AecIcon } from '../../shared/icon/icon';
import { CONSOLE_FILTER } from '../console/console-filter';

/**
 * The one status filter of every section on `/admin/requests` (AECI-1950, Chris's
 * ruling of 2026-12-03, `docs/ADMIN_PANEL_SPEC.md` §5.17a). Each section maps the tab
 * to its own API statuses in the web layer: "Added" and "Already listed" are both
 * Accepted, "Resolved" is Accepted and "Rejected" is Declined. The row's chip still
 * names the exact outcome.
 */
export type RequestTab = 'open' | 'accepted' | 'declined';

/**
 * The tab group, on the console's segmented filter. Like every console queue the
 * tab lives in the section's state, not the URL: three sections share one page, and
 * no queue on the console keeps its status filter in the URL.
 */
@Component({
  selector: 'aec-request-status-tabs',
  imports: [AecIcon],
  template: `
    <div [class]="f.toolbar">
      <div [class]="f.group">
        <span [id]="labelId()" [class]="f.label" i18n="@@admin.requests.filter.status.label"
          >Status</span
        >
        <div role="group" [attr.aria-labelledby]="labelId()" [class]="f.seg">
          @for (opt of options; track opt.key) {
            <button
              type="button"
              (click)="pick(opt.key)"
              [attr.aria-pressed]="value() === opt.key"
              [attr.data-tab]="opt.key"
              [class]="f.option"
            >
              @if (value() === opt.key) {
                <aec-icon name="check" decorative [size]="4" />
              }
              {{ opt.label }}
            </button>
          }
        </div>
      </div>
    </div>
  `,
})
export class RequestStatusTabs {
  /** The id of the "Status" label, unique per section. */
  readonly labelId = input.required<string>();
  readonly value = input.required<RequestTab>();
  /** A different tab was pressed. Pressing the current tab emits nothing. */
  readonly changed = output<RequestTab>();

  protected readonly f = CONSOLE_FILTER;

  protected readonly options: ReadonlyArray<{ key: RequestTab; label: string }> = [
    { key: 'open', label: $localize`:@@admin.requests.filter.status.open:Open` },
    { key: 'accepted', label: $localize`:@@admin.requests.tab.accepted:Accepted` },
    { key: 'declined', label: $localize`:@@admin.requests.tab.declined:Declined` },
  ];

  protected pick(tab: RequestTab): void {
    if (tab !== this.value()) this.changed.emit(tab);
  }
}
