import { Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AecCard } from '../shared/card/card';

import type { AlgoliaProductRecord } from '@aeci/shared/algolia-records';

import { IntegrationStat } from '../products/integration-stat';
import { RoleBadge } from '../products/role-badge';
import { RatingSummary } from '../reviews/rating-summary';
import { LogoOrInitial } from '../shared/logo-or-initial/logo-or-initial';

/**
 * Grid hit card for a `products` search result (AECI-142), bound to the
 * denormalized §7.1 Algolia record (no follow-up fetch).
 *
 * It is the `/products` card-grid tile (`products/product-card-grid.ts`) field
 * for field: logo or initial with the integration badge, then the name and
 * vendor, then the overall rating. The whole card is one link. A search result
 * should look like the same product does on `/products`; the earlier tile added
 * a description and taxonomy chips, which made the two pages read differently.
 * The connector / hybrid role chip is the grid tile's too: the record has carried
 * `product_role` since AECI-1086. A record indexed before then has no role and
 * shows no chip until the sync rewrites it. Since AECI-1662 the record carries
 * `connector_kind` too, so a connector's chip reads "Integration platform" or
 * "Sync Service" as on `/products`. A record indexed before then has no kind and
 * reads "Connector" until it is rewritten.
 */
@Component({
  selector: 'aec-search-product-card',
  imports: [RouterLink, AecCard, IntegrationStat, LogoOrInitial, RatingSummary, RoleBadge],
  host: { class: 'group/card block h-full' },
  template: `
    <div aecCard interactive [class]="'flex h-full flex-col gap-4 p-6'">
      <div class="flex items-start justify-between gap-3">
        <aec-logo-or-initial
          [claimStatus]="'server-filtered'"
          [src]="record().logo_url"
          [name]="record().name"
          size="sm"
        />
        <aec-integration-stat
          [count]="record().integration_count"
          [role]="record().product_role"
          [kind]="record().connector_kind"
          variant="badge"
        />
      </div>
      <div class="min-w-0 flex-1">
        <h2>
          <!-- The size sits on the span, not the h2 (DESIGN.md, the Unlayered-Heading Rule). -->
          <span class="block truncate text-t-20 leading-tight">
            <a
              [routerLink]="['/products', record().slug]"
              class="text-(--text-primary) no-underline transition-colors after:absolute after:inset-0 after:rounded-card group-hover/card:text-(--accent-primary) focus-visible:outline-0"
              >{{ record().name }}</a
            >
          </span>
        </h2>
        <p class="mt-1 truncate text-sm text-(--text-secondary)">
          @if (record().vendor_name; as vendorName) {
            {{ vendorName }}
          } @else {
            <span i18n="@@products.grid.vendor.none">Independent</span>
          }
        </p>
      </div>
      <!-- Role chip row, as the /products tile: connector / hybrid only. The row
           itself is gated so an application's card carries no empty flex gap.
           A record indexed before AECI-1086 has no role, so it is gated on the
           field being present too. AECI-1662: the chip reads the record's kind. A
           record indexed before then has none, and a connector reads "Connector". -->
      @if (record().product_role; as role) {
        @if (role !== 'application') {
          <div class="flex flex-wrap items-center gap-2">
            <aec-role-badge [role]="role" [kind]="record().connector_kind" />
          </div>
        }
      }
      <!-- Overall rating, omitted below the §5.5 ≥5-review gate. -->
      <aec-rating-summary
        variant="inline"
        [ratingOverall]="record().rating_overall_avg"
        [reviewCount]="record().review_count"
      />
    </div>
  `,
})
export class SearchProductCard {
  readonly record = input.required<AlgoliaProductRecord>();
}
