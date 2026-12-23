import { Component, input } from '@angular/core';

import type { StackMatch } from '@aeci/shared';

import type { StackFilterScope } from '../analytics/analytics';

import { ProductCard, type ProductRow } from './product-card';

/**
 * A header cell at the Label role. Exported so the `/search` Vendors table draws
 * the same header (AECI-1796).
 */
export const TABLE_HEADER_CELL_CLASS =
  'px-4 py-3 text-t-13 font-semibold tracking-[0.01em] whitespace-nowrap text-(--text-secondary)';

const TH_CLASS = TABLE_HEADER_CELL_CLASS;

/**
 * The table view of a product list: `/products`, the four taxonomy term pages
 * and the `/search` products tab (AECI-1793, mock-up 10). One table, so the
 * three cannot drift: before this each page carried its own copy of the header.
 *
 * Hairlines and no shadow or radius. A rule above the header, one under it and
 * one under each row (`tr[aec-product-card]`). The header cells are at the
 * Label role, 13px at 600, sentence case.
 *
 * The rating column is headed "Overall" (ruling 4 of 2026-11-16). It is the one
 * score lists carry, `rating_overall_avg`, and the product page names it the
 * same way. Below five reviews the cell is a dash (`aec-rating-summary`).
 *
 * The vendor and rating columns collapse below the `md` viewport breakpoint,
 * where the filter rail also collapses; the row explains why that is the
 * viewport and not a container query (`product-card.ts`).
 *
 * Below `md` the table fits its box at every phone width, 320px up (AECI-2517).
 * The layout is fixed, so no cell's content can widen the table. The count
 * column takes a set width and the name column takes the rest and wraps, so a
 * long name, a long vendor or the My stack match lines never push it sideways.
 * Cells pad 12px instead of 16px, and the count puts its noun under the number.
 * From `md` the table is the automatic layout it was. The host still scrolls
 * sideways as a last resort, so the page never does (`DESIGN.md` "ProductTable").
 */
@Component({
  selector: 'aec-product-table',
  imports: [ProductCard],
  host: { class: 'block overflow-x-auto border-t' },
  template: `
    <table
      class="w-full table-fixed border-collapse text-start text-t-14 md:table-auto md:min-w-[36rem]"
      i18n-aria-label="@@products.index.table.aria"
      aria-label="Products"
    >
      <thead>
        <tr class="border-b">
          <th scope="col" [class]="thStart" i18n="@@products.index.col.name">Name</th>
          <th
            scope="col"
            [class]="thStart + ' hidden md:table-cell'"
            i18n="@@products.index.col.vendor"
          >
            Vendor
          </th>
          <th
            scope="col"
            [class]="thEnd + ' hidden md:table-cell'"
            i18n="@@products.detail.reviews.item.overall"
          >
            Product quality
          </th>
          <th scope="col" [class]="thEnd + ' max-md:w-30'" i18n="@@products.index.col.integrations">
            Integrations
          </th>
        </tr>
      </thead>
      <tbody>
        @for (row of rows(); track row.slug) {
          <tr
            aec-product-card
            [product]="row"
            [stackMatches]="stackMatches()?.get(row.slug) ?? null"
            [stackScope]="stackScope()"
            [stackSaved]="stackSaved()?.has(row.slug) ?? false"
          ></tr>
        }
      </tbody>
    </table>
  `,
})
export class ProductTable {
  /** The rows, in the order the host already sorted them. */
  readonly rows = input.required<readonly ProductRow[]>();

  /**
   * AECI-2219 — the reader's My stack matches per row, keyed by slug, from
   * `createStackRowMatches`. `null`, the default, renders nothing, which is every
   * server render and every reader without a stack (`MY_STACK_SPEC.md` §13).
   */
  readonly stackMatches = input<ReadonlyMap<string, readonly StackMatch[]> | null>(null);
  /** Whole stack or one group, for the match count's wording. */
  readonly stackScope = input<StackFilterScope>('stack');
  /** AECI-2509 — the slugs of the rows the reader saved, for the "In your stack" mark. */
  readonly stackSaved = input<ReadonlySet<string> | null>(null);

  // AECI-2517: 12px side padding below `md`, the same as the row's cells.
  protected readonly thStart = `${TH_CLASS} text-start max-md:px-3`;
  protected readonly thEnd = `${TH_CLASS} text-end max-md:px-3`;
}
