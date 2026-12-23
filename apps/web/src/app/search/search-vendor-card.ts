import { Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AecCard } from '../shared/card/card';

import type { AlgoliaVendorRecord } from '@aeci/shared/algolia-records';

import { IntegrationStat } from '../products/integration-stat';
import { LogoOrInitial } from '../shared/logo-or-initial/logo-or-initial';

/**
 * Grid hit card for a `vendors` search result (AECI-142), bound to the
 * denormalized §7.1 vendor record.
 *
 * Built on the `/products` card-grid tile so the two tabs read the same: logo or
 * initial with the integration badge, then the company name and headquarters
 * where the product tile has its vendor. The whole card is one link. No
 * description, product count or founded year: the product tile carries none of
 * its equivalents. No account-status label either: AECI-1131 limited it to the
 * vendor detail hero and AECI-1264 removed it there too (2026-10-09).
 */
@Component({
  selector: 'aec-search-vendor-card',
  imports: [RouterLink, AecCard, IntegrationStat, LogoOrInitial],
  host: { class: 'group/card block h-full' },
  template: `
    <div aecCard interactive [class]="'flex h-full flex-col gap-4 p-6'">
      <div class="flex items-start justify-between gap-3">
        <aec-logo-or-initial
          [claimStatus]="'server-filtered'"
          [src]="record().logo_url"
          [name]="record().company_name"
          size="sm"
        />
        <aec-integration-stat [count]="record().integration_count" variant="badge" />
      </div>
      <div class="min-w-0 flex-1">
        <h2>
          <!-- The size sits on the span, not the h2 (DESIGN.md, the Unlayered-Heading Rule). -->
          <span class="block truncate text-t-20 leading-tight">
            <a
              [routerLink]="['/vendors', record().slug]"
              class="text-(--text-primary) no-underline transition-colors after:absolute after:inset-0 after:rounded-card group-hover/card:text-(--accent-primary) focus-visible:outline-0"
              >{{ record().company_name }}</a
            >
          </span>
        </h2>
        @if (record().headquarters; as hq) {
          <p class="mt-1 truncate text-sm text-(--text-secondary)">{{ hq }}</p>
        }
      </div>
    </div>
  `,
})
export class SearchVendorCard {
  readonly record = input.required<AlgoliaVendorRecord>();
}
