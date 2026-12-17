/**
 * The vendor portal's information architecture as data — the single source of
 * truth for the dashboard's nav rows.
 *
 * **Two route levels since AECI-666, ONE row on screen since §6.11**:
 * {@link VENDOR_NAV_ITEMS} is the row in vendor context, and
 * {@link VENDOR_PRODUCT_NAV_ITEMS} REPLACES it once a product is open. The shell
 * (`vendor-dashboard-tabbed.ts`) swaps the whole header — breadcrumb, title,
 * public link and tab row — to the product, so the two rows are never stacked.
 * AECI-959's segmented product row is gone with that change: both rows now use
 * the same underlined tab treatment, because only one is ever visible.
 *
 * Mirrors `admin/admin-nav.ts`. The paths are **relative**, deliberately: the
 * shell renders them with `routerLink` from a component whose `ActivatedRoute`
 * is the portal's parent route, so `overview` resolves under
 * `/vendor/:vendorSlug` on the real surface and under `/preview/vendor-dashboard`
 * in the dev-only concept preview, with no per-surface branching. An absolute
 * path here would send the preview to the live portal.
 *
 * "Vendor Overview" rather than "Overview": the portal's overview is one of
 * several overview-ish surfaces a signed-in operator meets (the admin console
 * has its own), and the vendor nav sits inside a page whose `h1` is the company
 * name, so naming the scope in the item is what makes the link self-describing
 * out of context — in the nav, in a screen-reader's link list, and in the browser
 * history entry the URL now produces.
 */

import {
  showsDataTab,
  showsCatalogTab,
  type CatalogueProductFields,
  type ProductFamilyFields,
} from './vendor-capabilities';

/**
 * One nav entry. `path` is relative to the route that renders the row: the
 * portal's parent route for {@link VENDOR_NAV_ITEMS}, the product route for
 * {@link VENDOR_PRODUCT_NAV_ITEMS} (the shell prefixes those with
 * `products/:productSlug/` because it renders both rows from the parent).
 */
export interface VendorNavItem {
  readonly path: string;
  readonly label: string;
  /**
   * Product row only: the `product_role`s the tab appears on. Absent means every
   * product. AECI-1083's Catalogue tab is the one user, because a catalogue exists
   * only for a `connector`-role product and an always-empty tab on every other
   * product is the thing §6.13 declined.
   */
  readonly roles?: readonly string[];
  /**
   * Vendor row only: shown to owner seats alone (`me.seat_owner`). The Billing tab
   * (AECI-1390) is the one user. A display hint: the API re-checks the bit.
   */
  readonly ownerOnly?: boolean;
  /**
   * Vendor row only: shown only while the tier's threads release switch is on
   * (`me.threads_enabled`, AECI-1553). Discussions is the one user.
   */
  readonly threadsOnly?: boolean;
}

/**
 * The portal's VENDOR-level sections, in nav order (nine; Billing and Proposed products
 * are owner-only). Adding a section is one
 * entry here plus its child route in `vendor.routes.ts` — the two files are read
 * together and nothing else lists the sections.
 *
 * ── WHY INTEGRATIONS IS NOT HERE ANY MORE (AECI-666) ────────────────────────
 * It moved down a level, to {@link VENDOR_PRODUCT_NAV_ITEMS}. An integration is
 * a thing that happens *to a product*, and a vendor with a dozen products was
 * reading one flat list to answer a per-product question. Its slot in the row is
 * taken by Messages, which is the surface that genuinely is vendor-wide: claim
 * approvals, seat changes and attestation nudges are addressed to the company,
 * not to one of its products.
 */
export const VENDOR_NAV_ITEMS: readonly VendorNavItem[] = [
  { path: 'overview', label: $localize`:@@vendor.nav.overview:Vendor Overview` },
  { path: 'profile', label: $localize`:@@vendor.nav.profile:Profile` },
  { path: 'products', label: $localize`:@@vendor.nav.products:Products` },
  { path: 'messages', label: $localize`:@@vendor.nav.messages:Messages` },
  // AECI-1551 (§15.11): every private row thread the company is on.
  // AECI-1553: dropped while the threads release switch is off (`threadsOnly`).
  // AECI-1952 (ruled 2026-12-16): named "Discussions", so it no longer reads like
  // Messages. The path stays `threads`.
  {
    path: 'threads',
    label: $localize`:@@vendor.nav.threads:Discussions`,
    threadsOnly: true,
  },
  // AECI-1160 (§6.19): what changed on the listing, and who changed it.
  { path: 'history', label: $localize`:@@vendor.nav.history:Changes` },
  { path: 'seats', label: $localize`:@@vendor.nav.seats:Seats` },
  // AECI-1390 (E5.4): owner seats only. The shell drops it for a member seat
  // (`ownerOnly`), and the page itself says so to a member who types the URL.
  { path: 'billing', label: $localize`:@@vendor.nav.billing:Billing`, ownerOnly: true },
  // AECI-1417 (E6b.5): new products AEC Integrations proposed for the company. Owner
  // seats only, for the reason Billing is: only an owner decides.
  {
    path: 'proposals',
    label: $localize`:@@vendor.nav.proposals:Proposed products`,
    ownerOnly: true,
  },
];

/**
 * The PRODUCT-level sections (AECI-666) — the row that takes over from
 * {@link VENDOR_NAV_ITEMS} on `…/products/:productSlug/*` (§6.11).
 *
 * Paths are relative to the product route, so the same two-file rule holds one
 * level down: an entry here plus a child route under `products/:productSlug`.
 *
 * "Profile" and not "Product Profile": unlike the vendor row — whose Overview
 * item names its scope because several overview-ish surfaces exist for one
 * signed-in operator — this row sits directly beneath an `h1` that is the
 * product's own name, under a breadcrumb ending in that name, inside a nav
 * labelled for that product. The scope is already said three times.
 */
export const VENDOR_PRODUCT_NAV_ITEMS: readonly VendorNavItem[] = [
  // AECI-1218: the product's checklist and plan. "Product Overview" names its
  // scope for the reason "Vendor Overview" does: both rows have an overview.
  { path: 'overview', label: $localize`:@@vendor.productNav.overview:Product Overview` },
  { path: 'profile', label: $localize`:@@vendor.productNav.profile:Profile` },
  { path: 'categories', label: $localize`:@@vendor.productNav.categories:Categories` },
  { path: 'trades', label: $localize`:@@vendor.productNav.trades:Trades` },
  { path: 'audiences', label: $localize`:@@vendor.productNav.audiences:Audiences` },
  { path: 'phases', label: $localize`:@@vendor.productNav.phases:Phases` },
  // AECI-2345 (`STAGE_1_5_SPEC.md` §14.7): the data a module or a platform holds. Only
  // on a product in a platform family, or one still storing a leftover list
  // ({@link showsDataTab}).
  { path: 'data', label: $localize`:@@vendor.productNav.data:Data` },
  { path: 'integrations', label: $localize`:@@vendor.productNav.integrations:Integrations` },
  // AECI-1179 (§11c.16): every product, every plan. A Free product reads its reviews too.
  { path: 'reviews', label: $localize`:@@vendor.productNav.reviews:Reviews` },
  {
    path: 'catalogue',
    label: $localize`:@@vendor.productNav.catalogue:Catalog`,
    roles: ['connector'],
  },
];

/** The product row for one product: {@link VENDOR_PRODUCT_NAV_ITEMS} minus any tab
 *  whose `roles` exclude the product's `product_role`, minus the Catalog tab unless
 *  the product's catalogue has been handed to the vendor (AECI-2206, {@link showsCatalogTab}),
 *  and minus the Data tab unless the product is in a platform family (AECI-2345,
 *  {@link showsDataTab}). A bare role string is read as a product with no kind, no
 *  catalogue and no family, so it has neither tab. */
export function productNavItemsFor(
  product: (CatalogueProductFields & ProductFamilyFields) | string | null | undefined,
): readonly VendorNavItem[] {
  const fields: CatalogueProductFields & ProductFamilyFields =
    typeof product === 'string' || product == null ? { product_role: product } : product;
  const productRole = fields.product_role;
  return VENDOR_PRODUCT_NAV_ITEMS.filter(
    (item) =>
      (!item.roles || (productRole != null && item.roles.includes(productRole))) &&
      (item.path !== 'catalogue' || showsCatalogTab(fields)) &&
      (item.path !== 'data' || showsDataTab(fields)),
  );
}

/**
 * Rest-state classes for one tab in either row (AECI-1809, mock-up 13, ruled
 * 2026-11-24: "Forest underline, weight 600. Labels at 16px").
 *
 * A 48px-tall, 16px label in secondary ink at weight 400. The current tab is Forest at
 * 600 with a 2px Forest underline drawn by the link's `::after`, which sits on the
 * row's hairline. A drawn bar rather than a bottom border: it needs no `-mb-px` pull
 * past the row (the cause of AECI-958's stray scrollbar) and no border-colour rule.
 * The ring is drawn INSIDE the tab (`-outline-offset-2`), because the row clips
 * anything outside it.
 *
 * `vendor-portal-nav.ts` puts the label in a grid beside an invisible weight-600 copy,
 * so each tab reserves its current width and marking a tab current never moves its
 * neighbours. The underline keys off `aria-current`, which `ariaCurrentWhenActive`
 * sets on the active link.
 */
export const VENDOR_NAV_ITEM_CLASS =
  'relative inline-flex min-h-12 shrink-0 items-center rounded-mark px-3 text-t-16 ' +
  'text-(--text-secondary) no-underline transition-colors duration-base ease-standard ' +
  'hover:text-(--text-primary) after:pointer-events-none after:absolute after:inset-x-3 ' +
  'after:bottom-0 after:h-[2px] after:bg-(--accent-primary) after:opacity-0 ' +
  'aria-[current=page]:after:opacity-100 focus-visible:outline-2 ' +
  'focus-visible:-outline-offset-2 focus-visible:outline-(--accent-primary)';

/**
 * Active-state classes, applied by `routerLinkActive`: Forest at weight 600.
 *
 * Type only. The underline is the `aria-current` variant above.
 */
export const VENDOR_NAV_ITEM_ACTIVE_CLASS = 'font-semibold text-(--accent-primary)';
