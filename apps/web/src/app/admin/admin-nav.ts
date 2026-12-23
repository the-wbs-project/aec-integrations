/**
 * The `/admin` information architecture as data — the single source of truth for
 * every surface that lists admin screens.
 *
 * Extracted from `admin-shell.ts` when the site header's "More" menu gained a
 * full Admin section, so the two lists could not drift. That menu is gone and
 * the header no longer restates this IA at all — it offers a single "Admin
 * portal" door (`layout/user-menu.ts`) and the console owns its own navigation.
 *
 * Two consumers today, both inside the console: `admin-shell.ts` renders the row,
 * and `admin-breadcrumb.ts` (AECI-777) derives the trail from it. That is not the
 * drift risk the "More" menu was — a second SURFACE restating the IA — but two
 * readings of one array, which is precisely what having the array is for.
 *
 * Groups and order mirror `docs/ADMIN_PANEL_SPEC.md` §5. Only routes that
 * **exist** are listed — nothing links to a 404, and no entry is rendered
 * disabled; a group with no items simply does not render at all.
 * Adding a screen is one entry here plus its route in `app.routes.ts`.
 *
 * ── HOW THE SHELL RENDERS THIS (AECI-694) ───────────────────────────────────
 * The eleven screens were a left sidebar until the vendor and user screens
 * became wide sortable tables and the 14rem rail turned into the thing standing
 * between an operator and the data. They are now a horizontal row of three
 * categories, each a dropdown.
 *
 * A group with exactly ONE screen collapses to a plain link, because a dropdown
 * that reveals a single destination is a click that buys nothing. That rule is
 * STRUCTURAL, not a flag: it keys off `items.length`, so the day Catalog gains a
 * second screen it becomes a dropdown with no edit here. The collapsed link is
 * labelled with the GROUP heading rather than the item's ("Catalog", not
 * "Coverage"), because at the top level of a nav the category is what is
 * self-describing.
 */

import type { AdminQueueKey } from './admin-summary.store';

/**
 * One nav entry. `badge` names the live queue this entry counts (AECI-922) —
 * previously a bare `true`, back when Review queue was the only badged screen and
 * "the count" could only mean one thing.
 *
 * It is a KEY rather than a flag because the group trigger sums the counts of the
 * entries under it (those in `ADMIN_TOTAL_QUEUE_KEYS`). A flag would make every
 * badged entry render the same number, and the Operations total would then be
 * that number times three.
 */
export interface AdminNavItem {
  path: string;
  label: string;
  badge?: AdminQueueKey;
}

/** A labelled group of entries. `id` names the group's panel. */
export interface AdminNavGroup {
  id: string;
  heading: string;
  /** Every entry, in order. The breadcrumb and the badge sum read this. */
  items: readonly AdminNavItem[];
  /**
   * The panel's labelled columns (AECI-1813, ruled 2026-11-24: Operations in two
   * columns, "Queues" and "Accounts and site"). Absent means one unlabelled list.
   * The columns hold exactly `items`, in the same order.
   */
  columns?: readonly AdminNavColumn[];
}

/** One labelled column of a group's panel. `id` wires the label to its `<ul>`. */
export interface AdminNavColumn {
  id: string;
  heading: string;
  items: readonly AdminNavItem[];
}

/** Operations' two columns (AECI-1813). Queues first: they carry the badges. */
const OPERATIONS_QUEUES: readonly AdminNavItem[] = [
  {
    path: '/admin/reviews',
    label: $localize`:@@admin.shell.nav.reviews:Review queue`,
    badge: 'reviews',
  },
  // AECI-1613 (`ADMIN_PANEL_SPEC.md` §5.20). Right after Review queue: an update
  // is the reviewer's own addition to a published review. It counts pending rows
  // of `review_updates`, a table no other queue reads, so the sum stays honest.
  {
    path: '/admin/review-updates',
    label: $localize`:@@admin.shell.nav.reviewUpdates:Review updates`,
    badge: 'reviewUpdates',
  },
  // AECI-1177 (`ADMIN_PANEL_SPEC.md` §5.13). The sixth badged queue, right after
  // Review queue because both moderate user-facing review content. It counts
  // pending rows of `review_responses`, a table no other queue reads, so the
  // Operations sum stays honest by construction.
  {
    path: '/admin/review-responses',
    label: $localize`:@@admin.shell.nav.reviewResponses:Review replies`,
    badge: 'reviewResponses',
  },
  // AECI-922 badges all three Operations queues, and the Operations trigger
  // shows their SUM. The sum is only honest because the queues are disjoint:
  // `/admin/requests` counts open CORRECTIONS and `/admin/claims` counts open
  // CLAIMS, which are two kinds of one `vendor_requests` table. That is also
  // why the Requests screen no longer offers a claims filter — a screen whose
  // rows outnumbered its own badge would read as a broken count.
  {
    path: '/admin/requests',
    label: $localize`:@@admin.shell.nav.requests:Requests`,
    badge: 'requests',
  },
  {
    path: '/admin/claims',
    label: $localize`:@@admin.shell.nav.claims:Vendor claims`,
    badge: 'claims',
  },
  // AECI-1008. The fifth badged queue. It counts open AECi-routed rows of
  // `integration_field_challenges`, a table no other queue reads, so the
  // Operations sum stays honest by construction. It sits beside Vendor claims
  // because both are a vendor asking AECi to decide.
  {
    path: '/admin/contests',
    label: $localize`:@@admin.shell.nav.contests:Change requests`,
    badge: 'contests',
  },
  // AECI-1539 (`ADMIN_PANEL_SPEC.md` §5.19). Beside Change requests because both
  // are the two companies talking about one integration. Not a queue, so no
  // badge and no part of the Operations sum: nothing in it waits on AECi.
  { path: '/admin/threads', label: $localize`:@@admin.shell.nav.threads:Row threads` },
  // AECI-946. The one badge that stays on its own entry: it is not in the
  // Operations sum or the header badge (`ADMIN_TOTAL_QUEUE_KEYS`). It sits here
  // rather than under Insights because it is a chore with a backlog, not a
  // number to read: every row is a URL an operator has to paste into Search
  // Console by hand.
  {
    path: '/admin/reindex',
    label: $localize`:@@admin.shell.nav.reindex:Re-index queue`,
    badge: 'reindex',
  },
];

const OPERATIONS_ACCOUNTS: readonly AdminNavItem[] = [
  { path: '/admin/vendors', label: $localize`:@@admin.shell.nav.vendors:Vendors` },
  // AECI-692 takes the slot "Reviewer bans" held. `/admin/users?banned=true`
  // is the same `banned_at IS NOT NULL` set with filters, search and paging,
  // and the detail page is now where ban and reinstate happen — so one entry
  // replaces the other rather than sitting beside it. The recorded ordering
  // rationale survives intact: claims → vendors → people is the escalation
  // order an operator actually walks.
  { path: '/admin/users', label: $localize`:@@admin.shell.nav.users:Users` },
  // AECI-1223. Not a queue, so no badge and no part of the Operations sum. It sits
  // in Operations rather than Insights because the question it answers is a support
  // case about one person ("did they get our email?"), not a trend.
  { path: '/admin/email', label: $localize`:@@admin.shell.nav.email:Email` },
  // AECI-1688 (`ADMIN_PANEL_SPEC.md` §5.22). Not a queue, so no badge. Beside Email
  // because both are operator tools about what customers are told, not trends.
  { path: '/admin/legal', label: $localize`:@@admin.shell.nav.legal:Legal versions` },
  // AECI-1665 (`ADMIN_PANEL_SPEC.md` §5.23). Not a queue, so no badge. Beside Legal
  // versions because both keep a legal promise the Terms make.
  { path: '/admin/dmca', label: $localize`:@@admin.shell.nav.dmca:Copyright notices` },
  { path: '/admin/system', label: $localize`:@@admin.shell.nav.system:System status` },
  // AECI-653. The global, filterable read of `audit_log` (`ADMIN_PANEL_SPEC.md`
  // §5.18). Last in Operations: it is where an operator goes after a queue or a
  // detail page has raised "who changed this, and when", not a queue itself.
  { path: '/admin/audit', label: $localize`:@@admin.shell.nav.audit:Audit log` },
];

/**
 * The §5 IA. **This list is complete**: every route in the spec's information
 * architecture exists and appears here (`/admin/activity` shipped with AECI-577,
 * `/admin/traffic` with AECI-578, `/admin/catalog` with AECI-579, `/admin/system`
 * with AECI-580, `/admin/audience` with AECI-586, `/admin/subscribers` with
 * AECI-859). `/admin/claims` arrives from Stage 2 (AECI-521) — it was a
 * hand-rolled entry in `admin-shell.ts` on `stage-2` and folded into this array
 * at the AECI-619 reconciliation.
 *
 * "Complete" means every route in §5 is linked, NOT that the array is closed:
 * AECI-859 added the thirteenth entry through exactly the one-array-entry
 * mechanic described above, and `admin-shell.component.spec.ts` pins the ordered
 * result so a later addition cannot land silently.
 */
export const ADMIN_NAV_GROUPS: readonly AdminNavGroup[] = [
  {
    id: 'admin-nav-insights',
    heading: $localize`:@@admin.shell.nav.group.insights:Insights`,
    items: [
      { path: '/admin/overview', label: $localize`:@@admin.shell.nav.overview:Overview` },
      { path: '/admin/activity', label: $localize`:@@admin.shell.nav.activity:Activity` },
      { path: '/admin/traffic', label: $localize`:@@admin.shell.nav.traffic:Traffic` },
      // AECI-2544 (`ADMIN_PANEL_SPEC.md` §5.3a). Its own screen, not a Traffic panel:
      // Traffic already fires nine live reads. PENDING RULING 2026-12-23: this placement.
      { path: '/admin/ai-traffic', label: $localize`:@@admin.shell.nav.aiTraffic:AI traffic` },
      // AECI-822 (`ADMIN_PANEL_SPEC.md` §5.24.4). Right after Traffic, because it
      // reads crawls of the same pages. Not a queue, so no badge and no part of
      // any §5.0c sum: its re-index lane is already counted on Re-index queue.
      { path: '/admin/seo', label: $localize`:@@admin.shell.nav.seo:Search` },
      { path: '/admin/audience', label: $localize`:@@admin.shell.nav.audience:Audience` },
      // AECI-859. Sits beside Audience rather than under Operations because what
      // it does is READ the mailing list, not administer it — there is no write
      // on that screen at all, and the only writer of `unsubscribed_at` is the
      // subscriber. Audience answers "how is the list doing"; Subscribers
      // answers "who is on it", so they are neighbours by construction.
      { path: '/admin/subscribers', label: $localize`:@@admin.shell.nav.subscribers:Subscribers` },
    ],
  },
  {
    id: 'admin-nav-catalog',
    heading: $localize`:@@admin.shell.nav.group.catalog:Catalog`,
    // AECI-722 gives Catalog its SECOND screen, which flips the group from a
    // collapsed plain link to a dropdown with no code change — exactly the
    // structural rule documented above. Connectors sits under Catalog rather
    // than Operations because what it does is inspect catalogue data; §5.7 put
    // Vendors under Operations on the mirror-image reasoning, that what THAT
    // screen does is account administration.
    items: [
      { path: '/admin/catalog', label: $localize`:@@admin.shell.nav.catalog:Coverage` },
      { path: '/admin/connectors', label: $localize`:@@admin.shell.nav.connectors:Connectors` },
    ],
  },
  {
    id: 'admin-nav-operations',
    heading: $localize`:@@admin.shell.nav.group.operations:Operations`,
    items: [...OPERATIONS_QUEUES, ...OPERATIONS_ACCOUNTS],
    columns: [
      {
        id: 'admin-nav-operations-queues',
        heading: $localize`:@@admin.shell.nav.column.queues:Queues`,
        items: OPERATIONS_QUEUES,
      },
      {
        id: 'admin-nav-operations-accounts',
        heading: $localize`:@@admin.shell.nav.column.accounts:Accounts and site`,
        items: OPERATIONS_ACCOUNTS,
      },
    ],
  },
];

/**
 * Rest-state classes for one item in the horizontal row, shared by the collapsed
 * single-screen links and by the category disclosure buttons. Exported rather
 * than written twice because the row has two kinds of control in it, and a row
 * where one item sits a pixel higher than its neighbours reads as a bug. Same
 * arrangement, and the same reason, as `vendor/vendor-nav.ts`.
 *
 * `-mb-px` + `border-b-2` pulls the item's own bottom border over the row's
 * hairline, which is what turns "a link that is coloured differently" into a
 * tab.
 *
 * The underline COLOUR is not a utility: `.aec-nav-tab` in `styles.css` owns it,
 * because the global `*` border-color rule is unlayered and therefore beats
 * `border-transparent` / `border-(--accent-primary)` outright. The class keys off
 * `aria-current`, so the mechanism is identical for the links and the buttons.
 */
export const ADMIN_NAV_ITEM_CLASS =
  'aec-nav-tab -mb-px flex min-h-11 shrink-0 cursor-pointer items-center gap-2 border-b-2 px-1 ' +
  'text-t-16 font-normal text-(--text-secondary) no-underline transition-colors duration-fast ' +
  'hover:text-(--text-primary) focus-visible:rounded-mark focus-visible:outline-3 ' +
  'focus-visible:outline-offset-0';

/** Active-state classes, applied by `routerLinkActive` on the collapsed links.
 *  Type only — the underline is `.aec-nav-tab[aria-current]`, which every item
 *  gets for free. */
export const ADMIN_NAV_ITEM_ACTIVE_CLASS = 'font-semibold text-(--accent-primary)';

/**
 * The disclosure button's classes: the shared item treatment plus the same two
 * active declarations as `aria-[current=true]:` variants.
 *
 * A button has no `routerLink` for `routerLinkActive` to hang off, so it sets
 * `aria-current="true"` itself from the router URL. Keep the two in lockstep:
 * the mechanism differs, the treatment must not.
 */
export const ADMIN_NAV_TRIGGER_CLASS = `${ADMIN_NAV_ITEM_CLASS} aria-[current=true]:font-semibold aria-[current=true]:text-(--accent-primary)`;

/**
 * ── THE BREADCRUMB READS THIS FILE TOO (AECI-777) ────────────────────────────
 *
 * `AdminBreadcrumb` derives its trail from the router URL against the array
 * above, which is why the array is data rather than markup. The consequence
 * worth stating: the nav and the trail cannot disagree about a screen's label or
 * which category it belongs to, because there is only one place either is
 * written. Adding a screen is still one entry here.
 */

/** Where a path sits in the IA: its category, and its own label. */
export interface AdminNavPosition {
  readonly groupHeading: string;
  readonly label: string;
}

/** Path → position, flattened once at module scope. The IA is a static array,
 *  so rebuilding this per breadcrumb instance would buy nothing. */
const NAV_POSITIONS = new Map<string, AdminNavPosition>(
  ADMIN_NAV_GROUPS.flatMap((group) =>
    group.items.map(
      (item) => [item.path, { groupHeading: group.heading, label: item.label }] as const,
    ),
  ),
);

/** The IA position of a nav-able admin path, or null if it names no screen.
 *  Null is the honest answer for `/admin/reviewers` (a redirect) and for a typo,
 *  and the breadcrumb degrades to its root crumb rather than inventing a trail. */
export function adminNavPosition(path: string): AdminNavPosition | null {
  return NAV_POSITIONS.get(path) ?? null;
}

/**
 * What a detail screen is called before its entity loads, keyed by the section
 * segment of `/admin/<section>/<id>`.
 *
 * ONE definition, two consumers: the breadcrumb's last crumb and the screen's
 * own `h2`, which both show this word until the fetch resolves and the entity's
 * real name replaces it. They previously carried separate message ids for the
 * same string (`@@admin.vendors.detail.heading` and friends), which is a
 * translation that can drift between two places showing it simultaneously.
 *
 * A section with no entry falls back to its URL segment, which is ugly but never
 * wrong — the map is not a gate on rendering.
 */
export const ADMIN_DETAIL_FALLBACK_LABELS: Readonly<Record<string, string>> = {
  vendors: $localize`:@@admin.breadcrumb.detail.vendors:Vendor`,
  users: $localize`:@@admin.breadcrumb.detail.users:Account`,
  claims: $localize`:@@admin.breadcrumb.detail.claims:Vendor claim`,
  connectors: $localize`:@@admin.breadcrumb.detail.connectors:Connector catalogue`,
  threads: $localize`:@@admin.breadcrumb.detail.threads:Row thread`,
};
