/**
 * Synthetic fixtures for the vendor dashboard (AECI-522) — feed the dev-only
 * preview (`preview/vendor-dashboard/`) and the component specs so the whole
 * surface can be reviewed + axe-scanned without a real vendor session.
 *
 * NOT production data. The shapes match `@aeci/shared` (`VendorMeResponse`,
 * `VendorSeat`, `TaxonomyResponse`) so the same presentational components render
 * fixtures here and live `/api/vendor/*` data on the real surface. All four
 * entitlement states are provided (AECI-614 / `STAGE_2_PAID_TIERS_SPEC.md` §8) so
 * the plan panel can be reviewed and asserted in every direction: active with a
 * far term, active and expiring soon, downgraded after a revoke, and never
 * arranged at all.
 */
import type {
  DataObjectOption,
  VendorSharedRow,
  ListVendorIntegrationsResponse,
  OwnedIntegration,
  ProductVersion,
  TaxonomyResponse,
  TaxonomyTermWithCount,
  VendorClaim,
  VendorContest,
  VendorIntegration,
  VendorEntitlementBlock,
  VendorMeResponse,
  VendorAttestationNotification,
  VendorAeciOverrideNotification,
  VendorContestNotification,
  VendorProductRequest,
  VendorProductRequestNotification,
  ListVendorContestsResponse,
  VendorProduct,
  VendorProductConnectorsResponse,
  ListVendorDeliveredPairsResponse,
  VendorSeat,
  ManageableSeatInvite,
  PendingSeatClaim,
  VendorChecklistResponse,
  VendorProductChecklistResponse,
  VendorProductChecklistSummary,
  VendorAgreementAcceptance,
  VendorBillingResponse,
  VendorPendingGrant,
} from '@aeci/shared';
// Subpath import, deliberately: the capability registry is zod-free and kept off
// the root barrel so it cannot drag the schema set into a lazy route's graph
// (`STAGE_2_PAID_TIERS_SPEC.md` §3.1 / §10 R11). `/vendor` is a lazy route and
// is explicitly ALLOWED to consult it (§3.3c) — cacheable public SSR is not.
import { capabilitiesFor } from '@aeci/shared/entitlements';
import {
  AGREEMENT_CHECKBOX_LABELS,
  EMPTY_CONTESTABLE_FIELDS,
  EMPTY_SIDE_LINKS,
  LEGAL_AGREEMENT_CURRENT_VERSIONS,
  LEGAL_POLICY_CURRENT_VERSIONS,
  PLANS_PAGE_CURRENT_VERSION,
  plansPageSha256,
} from '@aeci/shared';

/**
 * The AECI-1008 contest fields a fixture integration carries by default: the
 * caller is not the owner and nothing is on file. `INTEGRATION_PROCORE` and
 * `INTEGRATION_VENDOR_B` override them with real values and an owned row.
 */

/**
 * The integration detail page fields (AECI-1150 to AECI-1154), at the values an
 * older API reads as. Spread into every fixture so each stays a complete
 * `VendorIntegration`; a fixture that needs a real value sets it after the spread.
 */
const DETAIL_DEFAULTS = {
  counterpart_links: EMPTY_SIDE_LINKS,
  origin: 'aeci',
  created_at: null,
  maintained_by: 'aeci',
  last_reviewed_at: null,
  pricing_url: null,
  // AECI-2039: no fixture row is a claimed Sync Service row.
  flows_maintained_by_owner: false,
  owner_flows: null,
} as const satisfies Partial<VendorIntegration>;

/** The same for each claim (AECI-1153): who added it, when, and any disagreement. */
const CLAIM_DETAIL_DEFAULTS = {
  added_by: null,
  can_delete: false,
  created_at: null,
  disagreement: null,
  owner_answer: null,
} as const satisfies Partial<VendorClaim>;

const NOT_OWNER: Pick<
  VendorIntegration,
  | 'is_owner'
  | 'owner'
  | 'contestable_fields'
  | 'endpoint_vendors'
  | 'claimed_at'
  | 'retired_at'
  | 'retired_by'
> = {
  is_owner: false,
  owner: null,
  contestable_fields: EMPTY_CONTESTABLE_FIELDS,
  endpoint_vendors: [],
  // AECI-1005 / AECI-1010: unclaimed and live unless a fixture says otherwise.
  claimed_at: null,
  retired_at: null,
  retired_by: null,
};

/** The counterpart vendor on the Procore edges, for contest fixtures. */
const PROCORE_VENDOR = { id: '00000000-0000-4000-8000-0000000052f1', name: 'Procore Technologies' };
/** The counterpart vendor on the Autodesk Build edge. */
const AUTODESK_VENDOR = { id: '00000000-0000-4000-8000-0000000052f2', name: 'Autodesk' };
/** The caller's own company as a contest names it. Mirrors VENDOR_ME_FIXTURE. */
const SUMMIT_VENDOR = { id: '00000000-0000-4000-8000-000000005200', name: 'Summit BIM' };

/**
 * `description` is not decoration here. The taxonomy editor (AECI-915) renders
 * it behind an info control on the summary card and as its own column in the
 * picker modal, so a fixture that left it `null` would make the preview and the
 * component specs exercise only the empty branch. Copy follows the register of
 * `apps/api/seed/taxonomy.sql` (AECI-911): one sentence naming what belongs,
 * plus a second pointing at the near-neighbour where there is one.
 */
function term(
  slug: string,
  name: string,
  display_order: number,
  product_count = 0,
  description: string | null = null,
): TaxonomyTermWithCount {
  return { id: `tax-${slug}`, slug, name, description, display_order, product_count };
}

/** The category/audience/phase/trade vocabulary the product editor picks from. */
export const VENDOR_TAXONOMY_FIXTURE: TaxonomyResponse = {
  categories: [
    term(
      'project-management',
      'Project management',
      1,
      18,
      'Schedules, tasks, budgets, and program tracking from the office. Day-to-day site capture belongs under Field reporting.',
    ),
    term(
      'bim-authoring',
      'BIM authoring',
      2,
      12,
      'Tools that create and edit the model itself, discipline by discipline. Clash detection and federation belong under BIM coordination.',
    ),
    term(
      'estimating',
      'Estimating',
      3,
      9,
      'Quantity takeoff, unit pricing, assemblies, and cost databases.',
    ),
    term(
      'document-control',
      'Document control',
      4,
      7,
      'System of record for drawings, specs, and project files, with versioning and access control.',
    ),
    term(
      'field-reporting',
      'Field reporting',
      5,
      6,
      'What the crew does on site: daily logs, photos, timecards, and mobile capture.',
    ),
    term(
      'reality-capture',
      'Reality capture',
      6,
      4,
      'Laser scanning and photogrammetry that turn the built condition into a point cloud or mesh.',
    ),
  ],
  audiences: [
    term(
      'architects',
      'Architects',
      1,
      14,
      'Architectural practices and the people designing the building.',
    ),
    term(
      'structural-engineers',
      'Structural engineers',
      2,
      11,
      'Structural design and analysis practices. Use Architects for the design lead.',
    ),
    term(
      'general-contractors',
      'General contractors',
      3,
      13,
      'Firms holding the prime construction contract and running the build.',
    ),
    term(
      'estimators',
      'Estimators',
      4,
      8,
      'The job title pricing the work, wherever they sit. Project managers run it once it is won.',
    ),
    term(
      'project-managers',
      'Project managers',
      5,
      15,
      'The job title accountable for scope, cost, and schedule on a live project.',
    ),
  ],
  phases: [
    term(
      'preconstruction',
      'Preconstruction',
      1,
      16,
      'Between a design and a signed contract: budgeting, bidding, and buyout.',
    ),
    term('design', 'Design', 2, 19, 'Schematic design through construction documents.'),
    term(
      'construction',
      'Construction',
      3,
      22,
      'Work in the field, from mobilisation to substantial completion.',
    ),
    term(
      'operations',
      'Operations',
      4,
      7,
      'After handover: occupancy, maintenance, and the building in use.',
    ),
  ],
  // The fourth facet (AECI-538/544), which landed on `main` after these fixtures
  // were written and arrives here with the AECI-619 reconciliation. Slugs are real
  // entries from the governed closed vocabulary (`apps/api/seed/trades.sql`) — a
  // fixture must not invent one, because the trade facet is find-only and an
  // unseeded slug is exactly the state the vocabulary exists to prevent.
  trades: [
    term(
      'concrete',
      'Concrete',
      1,
      11,
      'Cast-in-place and precast concrete: formwork, placement, and finishing.',
    ),
    term(
      'electrical',
      'Electrical',
      2,
      9,
      'Power distribution, lighting, and branch wiring. Low-voltage systems are their own trade.',
    ),
    term(
      'hvac-mechanical',
      'HVAC & Mechanical',
      3,
      8,
      'Heating, ventilation, air conditioning, and mechanical piping.',
    ),
    term(
      'structural-steel',
      'Structural Steel & Metals',
      4,
      5,
      'Structural steel fabrication and erection, plus miscellaneous metals.',
    ),
  ],
  total_products: 18,
};

/** The Managed block, as the server serves it for an active `verified` row. */
const MANAGED_PLAN: VendorEntitlementBlock = {
  tier: 'verified',
  status: 'active',
  period_end: '2027-07-01T00:00:00.000Z',
  ended_at: null,
  capabilities: [...capabilitiesFor('verified')],
};

/** The Free block for a seat with no entitlement row (`status: null`). */
const FREE_PLAN: VendorEntitlementBlock = {
  tier: 'unclaimed',
  status: null,
  period_end: null,
  ended_at: null,
  capabilities: [...capabilitiesFor('unclaimed')],
};

/**
 * Copy the vendor's entitlement block into every product's `plan`. Since AECI-1355
 * the server fills each product's `plan` from that product's own license, so this
 * models the common case: every product licensed (or none), the vendor block and
 * each product block alike. The block shape is unchanged. A mixed-plan fixture sets
 * `plan` per product instead; the server can now produce one, where the vendor
 * block is `verified` and an unlicensed product's block is Free.
 */
export function withProductPlans(me: VendorMeResponse): VendorMeResponse {
  return { ...me, products: me.products.map((p) => ({ ...p, plan: me.entitlement })) };
}

const PRIMARY_PRODUCT: VendorProduct = {
  id: '00000000-0000-4000-8000-000000005201',
  slug: 'summit-model-coordination',
  name: 'Summit Model Coordination',
  is_primary: true,
  summary: 'Clash detection and model coordination for multidiscipline BIM teams.',
  description:
    'Clash detection and model coordination for multidiscipline BIM teams, with issue tracking that syncs back to the authoring tools.',
  website: 'https://summitbim.example.com',
  tool_integrations_url: 'https://summitbim.example.com/integrations',
  api_docs_url: 'https://developers.summitbim.example.com',
  logo_url: null,
  category_slugs: ['bim-authoring', 'document-control'],
  audience_slugs: ['architects', 'structural-engineers'],
  phase_slugs: ['design', 'construction'],
  // AECI-963. Populated here and `null` on the secondary product below, so the
  // preview exercises BOTH the authored and the empty state without editing.
  // Group `name`s are the canonical taxonomy labels — the server resolves them on
  // every write, so a fixture carrying anything else would model a state the API
  // cannot produce.
  usefulness: {
    audiences: [
      {
        slug: 'architects',
        name: 'Architects',
        points: [
          'Run clash detection against the consultant models before each issue.',
          'Track unresolved coordination issues back to the sheet they came from.',
        ],
      },
    ],
    phases: [
      {
        slug: 'design',
        name: 'Design',
        points: ['Catch structural and MEP conflicts while the model is still cheap to change.'],
      },
    ],
  },
  // Sparse by design: a multidiscipline coordination tool is horizontal, so it
  // carries no trades. This is the COMMON case, and the fixture models it.
  trade_slugs: [],
  // AECI-2345: a platform, so the preview's Data tab shows the platform view. Its own
  // list is the data every product on it shares (`STAGE_1_5_SPEC.md` §14.5).
  data_object_slugs: ['models', 'documents'],
  module_of: null,
  modules: [
    {
      id: '00000000-0000-4000-8000-000000005202',
      slug: 'summit-field-issues',
      name: 'Summit Field Issues',
    },
  ],
  platform_shared_data_objects: [],
  product_role: 'application',
  connector_kind: null,
  has_connector_catalog: false,
  connector_catalog_managed_by: null,
  integration_count: 14,
  review_count: 6,
  updated_at: '2026-07-18T12:00:00.000Z',
  plan: MANAGED_PLAN,
  hidden: null,
};

const SECONDARY_PRODUCT: VendorProduct = {
  id: '00000000-0000-4000-8000-000000005202',
  slug: 'summit-field-issues',
  name: 'Summit Field Issues',
  is_primary: false,
  summary: null,
  description: 'Punch-list and field-issue capture that rolls up into the coordination model.',
  website: null,
  tool_integrations_url: null,
  api_docs_url: null,
  logo_url: null,
  category_slugs: ['field-reporting'],
  audience_slugs: ['general-contractors', 'project-managers'],
  phase_slugs: ['construction'],
  // The null path: nothing authored yet, which is every product's starting state.
  usefulness: null,
  // The uncommon case, so the chips render in at least one fixture path.
  trade_slugs: ['hvac-mechanical', 'electrical'],
  // AECI-2345: a module of the primary product, so the preview's Data tab shows the
  // "Part of" line and a picker without the platform's shared data.
  data_object_slugs: ['punch-lists', 'rfis'],
  module_of: {
    id: '00000000-0000-4000-8000-000000005201',
    slug: 'summit-model-coordination',
    name: 'Summit Model Coordination',
  },
  modules: [],
  platform_shared_data_objects: [
    { slug: 'models', name: 'Models' },
    { slug: 'documents', name: 'Documents' },
  ],
  product_role: 'application',
  connector_kind: null,
  has_connector_catalog: false,
  connector_catalog_managed_by: null,
  integration_count: 3,
  review_count: 0,
  updated_at: '2026-07-02T09:30:00.000Z',
  plan: MANAGED_PLAN,
  hidden: null,
};

/** A verified, multi-seat vendor with two products and two open corrections. Its
 *  profile has no logo and its second product no website or logo, so the overview
 *  (AECI-983) renders gap rows from the default fixture. */
export const VENDOR_ME_FIXTURE: VendorMeResponse = {
  vendor: {
    id: '00000000-0000-4000-8000-000000005200',
    slug: 'summit-bim',
    company_name: 'Summit BIM',
    verified: true,

    description:
      'Model coordination and field tooling for AEC teams. Founded by structural engineers.',
    website: 'https://summitbim.example.com',
    headquarters: 'Denver, CO',
    founded_year: 2014,
    ownership_type: 'private',
    parent_company: null,
    company_size: '51-200',
    funding_stage: 'Series A',
    contact_email: 'hello@summitbim.example.com',
    phone_number: '+1 303 555 0142',
    logo_url: null,

    linkedin_url: 'https://www.linkedin.com/company/summit-bim',
    x_url: null,
    facebook_url: null,
    instagram_url: null,
    youtube_url: null,
    crunchbase_url: null,
    wiki_url: null,
    github_org: 'summit-bim',

    created_at: '2025-11-03T00:00:00.000Z',
    updated_at: '2026-07-18T12:00:00.000Z',
    hidden: null,
  },
  products: [PRIMARY_PRODUCT, SECONDARY_PRODUCT],
  requests: [
    {
      id: '00000000-0000-4000-8000-0000000052a1',
      kind: 'correction',
      target_type: 'product',
      target_id: PRIMARY_PRODUCT.id,
      status: 'in_review',
      created_at: '2026-07-20T15:00:00.000Z',
      resolved_at: null,
    },
    // A second, still-`open` correction against the company itself, so the
    // overview's "Needs you now" band and Suggestions tile (AECI-983) show both
    // pill states and a count above one.
    {
      id: '00000000-0000-4000-8000-0000000052a3',
      kind: 'correction',
      target_type: 'vendor',
      target_id: '00000000-0000-4000-8000-000000005200',
      status: 'open',
      created_at: '2026-08-02T09:00:00.000Z',
      resolved_at: null,
    },
    {
      id: '00000000-0000-4000-8000-0000000052a2',
      kind: 'claim',
      target_type: 'vendor',
      target_id: '00000000-0000-4000-8000-000000005200',
      status: 'resolved',
      created_at: '2026-06-01T10:00:00.000Z',
      resolved_at: '2026-06-04T14:00:00.000Z',
    },
  ],
  seat_count: 3,
  seat_owner: true,
  threads_enabled: true,
  // The entitlement block (AECI-611). `vendors.verified` is a MIRROR of an
  // ACTIVE entitlement (`STAGE_2_PAID_TIERS_SPEC.md` §2.1), so a fixture with
  // `verified: true` must carry an active row or it describes a drifted state
  // the daily `license_mirror_drift` check would flag as an error.
  entitlement: MANAGED_PLAN,
};

/** An unverified single-seat vendor with no products or requests yet — the
 *  free/default baseline, for reviewing the "Unverified" + empty states. */
export const VENDOR_ME_UNVERIFIED_FIXTURE: VendorMeResponse = {
  vendor: {
    ...VENDOR_ME_FIXTURE.vendor,
    id: '00000000-0000-4000-8000-000000005210',
    slug: 'northwind-estimating',
    company_name: 'Northwind Estimating',
    verified: false,
    description: null,
    github_org: null,
    linkedin_url: null,
  },
  products: [],
  requests: [],
  seat_count: 1,
  seat_owner: true,
  threads_enabled: true,
  // The mirror's other side: no live license → `unclaimed` → the Free
  // capabilities (AECI-1214), and `verified: false` above. `status: null` = no
  // license at all, as opposed to a lapsed one.
  entitlement: FREE_PLAN,
};

/**
 * The connector catalogue-maintenance seat (AECI-724, `STAGE_2_SPEC.md` §8.9): a
 * pure iPaaS vendor with NO license (`status: null`) and one Integration platform
 * product AECi holds a catalogue for (AECI-2044). The plan panel renders its
 * `catalogue` state for this, never the `none` upsell.
 */
export const VENDOR_ME_CONNECTOR_SEAT_FIXTURE: VendorMeResponse = withProductPlans({
  vendor: {
    ...VENDOR_ME_UNVERIFIED_FIXTURE.vendor,
    id: '00000000-0000-4000-8000-000000005230',
    slug: 'agave-inc',
    company_name: 'Agave',
  },
  products: [
    {
      ...VENDOR_ME_FIXTURE.products[0]!,
      id: '00000000-0000-4000-8000-000000005231',
      slug: 'agave',
      name: 'Agave',
      product_role: 'connector',
      // AECI-2044: the seat is an Integration platform's, with a catalogue to maintain.
      connector_kind: 'integration_platform',
      has_connector_catalog: true,
      // AECI-2206: handed to the vendor, so the Catalog tab shows.
      connector_catalog_managed_by: 'vendor',
      // AECI-2345: a connector is in no platform family, so it has no Data tab.
      data_object_slugs: [],
      modules: [],
      integration_count: 0,
      review_count: 0,
    },
  ],
  requests: [],
  seat_count: 1,
  seat_owner: true,
  threads_enabled: true,
  // Ruling 2026-10-02: the catalogue seat holds the Free edits too (§13.3).
  entitlement: FREE_PLAN,
});

// ─── The §8 entitlement states (AECI-614) ────────────────────────────────────
//
// `VENDOR_ME_FIXTURE` is state 1 (active, far term) and
// `VENDOR_ME_UNVERIFIED_FIXTURE` is the never-arranged baseline. These two add
// the remaining panels, so all of them are reviewable in the preview and
// assertable in the specs.
//
// `period_end` is RELATIVE to load time, deliberately: an absolute date would
// quietly stop being "soon" and the expiring panel would rot into the quiet one
// the first time someone opened the preview after that date.

/** Days from now, as the ISO timestamp the API serves. */
function inDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

/**
 * State 2: verified, term inside the panel's warning window. Still fully
 * capable until the end date. The lapse (AECI-1404) ends the term that day, not before.
 */
export const VENDOR_ME_EXPIRING_FIXTURE: VendorMeResponse = withProductPlans({
  ...VENDOR_ME_FIXTURE,
  entitlement: {
    tier: 'verified',
    status: 'active',
    period_end: inDays(12),
    ended_at: null,
    capabilities: [...capabilitiesFor('verified')],
  },
});

/**
 * State 3: DOWNGRADED. A vendor who had an entitlement and no longer does, which
 * `status: 'revoked'` distinguishes from the `status: null` never-arranged case
 * above. `vendor.verified` is false because the mirror follows the row (§2.1),
 * `tier` is `unclaimed`, so it lands on the Free plan (AECI-1214): company
 * details and the four `listing_tier` product fields stay editable, and every
 * Managed-only field renders read-only.
 *
 * The seats, the products, the requests and the integrations are all untouched
 * on purpose: §5.2 is that clearing an entitlement does NOT revoke seats, and
 * this fixture is what proves the dashboard keeps its promise that nothing was
 * taken away except the badge and the Managed edits.
 */
export const VENDOR_ME_DOWNGRADED_FIXTURE: VendorMeResponse = withProductPlans({
  ...VENDOR_ME_FIXTURE,
  vendor: { ...VENDOR_ME_FIXTURE.vendor, verified: false },
  // A lapsed row resolves to the Free plan (§13.2), so the Free capabilities.
  entitlement: {
    tier: 'unclaimed',
    status: 'revoked',
    period_end: inDays(-45),
    ended_at: inDays(-45),
    capabilities: [...capabilitiesFor('unclaimed')],
  },
});

// ─── The Free plan presets (AECI-1218, `STAGE_2_PAID_TIERS_SPEC.md` §13) ─────

/**
 * Free, never had a plan: the same two products as the default fixture, on a seat
 * with NO entitlement row (`status: null`). Not a connector vendor, so it is not
 * the §8.9 catalogue seat. The pilot-ended banner must not show here (§13.11).
 */
export const VENDOR_ME_FREE_FIXTURE: VendorMeResponse = withProductPlans({
  ...VENDOR_ME_FIXTURE,
  vendor: { ...VENDOR_ME_FIXTURE.vendor, verified: false },
  entitlement: FREE_PLAN,
});

/**
 * Pilot ended: a Managed row an admin cleared two weeks ago (`revoked`, with
 * `ended_at` set). Lands on the Free plan (§13.1 decision 8), so the banner shows
 * and the Managed-only fields render locked.
 */
export const VENDOR_ME_PILOT_ENDED_FIXTURE: VendorMeResponse = withProductPlans({
  ...VENDOR_ME_FIXTURE,
  vendor: { ...VENDOR_ME_FIXTURE.vendor, verified: false },
  entitlement: {
    tier: 'unclaimed',
    status: 'revoked',
    period_end: inDays(-14),
    ended_at: inDays(-14),
    capabilities: [...capabilitiesFor('unclaimed')],
  },
});

/**
 * The removal election's window is open (AECI-1618): the subscription lapsed 20 days ago,
 * so an owner seat can still blank its text for 10 more days. Reach it from
 * `/preview/vendor-dashboard/products/<slug>/overview?fixture=removal-election`.
 */
export const VENDOR_ME_REMOVAL_ELECTION_FIXTURE: VendorMeResponse = withProductPlans({
  ...VENDOR_ME_FIXTURE,
  entitlement: {
    tier: 'unclaimed',
    status: 'expired',
    period_end: inDays(-20),
    ended_at: inDays(-20),
    capabilities: [...capabilitiesFor('unclaimed')],
  },
});

/**
 * One product's license ended (AECI-1408, `VENDOR_SIGNUP_PROCESS.md` §3 step 10).
 *
 * The vendor still holds Managed, so the vendor-wide banner stays hidden. The
 * second product's license lapsed 10 days ago, so its pages carry the
 * product-ended banner and its plan panel reads `ended`. The primary product's
 * end day was yesterday and the daily job has not ended it yet, so its panel
 * reads `overdue`: "Managed ended on {date}. The change is on its way."
 */
export const VENDOR_ME_PRODUCT_ENDED_FIXTURE: VendorMeResponse = {
  ...VENDOR_ME_FIXTURE,
  products: [
    { ...PRIMARY_PRODUCT, plan: { ...MANAGED_PLAN, period_end: inDays(-1) } },
    {
      ...SECONDARY_PRODUCT,
      plan: {
        tier: 'unclaimed',
        status: 'expired',
        period_end: inDays(-10),
        ended_at: inDays(-10),
        capabilities: [...capabilitiesFor('unclaimed')],
      },
    },
  ],
  entitlement: MANAGED_PLAN,
};

/**
 * A vendor whose catalog is big enough to test the product list (§6.11) at length.
 *
 * The two-product fixture above is the honest shape of the seeded vendor and is
 * right for every OTHER case, but a list of two tells you nothing about how the
 * product list reads when you cannot take it in at a glance, which is the case
 * the real vendors are in and the fixtures never were.
 *
 * Deliberately unsorted here, so the list's alphabetical ordering is visible
 * rather than accidental.
 */
const LARGE_CATALOG_NAMES: readonly string[] = [
  'Summit Model Coordination',
  'Summit Field Issues',
  'Summit Cost Control',
  'Summit Punch',
  'Summit Handover',
  'Summit Reality Capture',
  'Summit Schedule Link',
  'Summit RFI Desk',
  'Summit Submittal Desk',
  'Summit Drawing Register',
  'Summit Asset Register',
  'Summit Commissioning',
  'Summit Quantity Takeoff',
  'Summit Site Diary',
  'Summit Safety Observations',
  'Summit Change Orders',
  'Summit Daily Reports',
  'Summit Equipment Log',
  'Summit Warranty Tracker',
  'Summit Closeout',
];

export const VENDOR_ME_LARGE_CATALOG_FIXTURE: VendorMeResponse = {
  ...VENDOR_ME_FIXTURE,
  products: LARGE_CATALOG_NAMES.map((name, i) => ({
    ...(i === 0 ? PRIMARY_PRODUCT : SECONDARY_PRODUCT),
    id: `00000000-0000-4000-8000-0000000053${String(i).padStart(2, '0')}`,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name,
    is_primary: i === 0,
    // AECI-2345: the last product was unlinked from its platform and kept its list, so
    // the preview shows the leftover-list notice and its "Clear the list" button.
    ...(i === LARGE_CATALOG_NAMES.length - 1
      ? { module_of: null, modules: [], platform_shared_data_objects: [] }
      : {}),
  })),
};

/**
 * Mixed plans: 12 products, five on Managed and seven on Free.
 *
 * PREVIEW ONLY. The server cannot produce this payload yet: until per-product
 * plans exist it copies the vendor's block into every product (§13.7), so every
 * product carries the same plan. The portal reads `product.plan` through
 * `productCan`, so this fixture is how the per-product screens are reviewed before
 * the `product_plans` table lands. The vendor-level block is Managed, which is
 * what the server would serve for a vendor holding any Managed product.
 */
const MIXED_MANAGED_INDEXES: ReadonlySet<number> = new Set([0, 2, 5, 6, 7]);

export const VENDOR_ME_MIXED_FIXTURE: VendorMeResponse = {
  ...VENDOR_ME_FIXTURE,
  products: LARGE_CATALOG_NAMES.slice(0, 12).map((name, i) => ({
    ...(i === 0 ? PRIMARY_PRODUCT : SECONDARY_PRODUCT),
    id: `00000000-0000-4000-8000-0000000054${String(i).padStart(2, '0')}`,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name,
    is_primary: i === 0,
    plan: MIXED_MANAGED_INDEXES.has(i) ? MANAGED_PLAN : FREE_PLAN,
  })),
  entitlement: MANAGED_PLAN,
};

// ─── Checklist fixtures (AECI-1218, `STAGE_2_PAID_TIERS_SPEC.md` §13.10) ─────

/** Which product steps a fixture product has finished. */
export interface ProductChecklistFixtureState {
  readonly details: boolean;
  readonly list: boolean;
  readonly claims: boolean;
  readonly flows: boolean;
}

/** Which checklist steps a fixture vendor has finished. A product missing from
 *  `products` has finished nothing. */
export interface ChecklistFixtureState {
  readonly company: boolean;
  readonly invited: boolean;
  readonly products: Readonly<Record<string, ProductChecklistFixtureState>>;
}

export const NOTHING_CHECKED: ChecklistFixtureState = {
  company: false,
  invited: false,
  products: {},
};

const NO_PRODUCT_STEPS: ProductChecklistFixtureState = {
  details: false,
  list: false,
  claims: false,
  flows: false,
};

/**
 * One product's checklist, scored the way AECI-1217 scores it: "Confirm data
 * flows" counts only when the product's plan holds `attestation.author` (every live
 * plan since AECI-2038), and a finished step reads `done` whether or not it counts.
 */
export function productChecklistFixture(
  product: VendorProduct,
  state: ChecklistFixtureState,
): VendorProductChecklistResponse {
  const p = state.products[product.id] ?? NO_PRODUCT_STEPS;
  const flowsCount = product.plan.capabilities.includes('attestation.author');
  const steps: VendorProductChecklistResponse['steps'] = [
    { key: 'product_details', status: p.details ? 'done' : 'todo', counts: true },
    { key: 'integration_list', status: p.list ? 'done' : 'todo', counts: true },
    { key: 'claim_integrations', status: p.claims ? 'done' : 'todo', counts: true },
    {
      key: 'confirm_data_flows',
      status: p.flows ? 'done' : flowsCount ? 'todo' : 'optional',
      counts: flowsCount,
    },
  ];
  const counted = steps.filter((s) => s.counts);
  const done = counted.filter((s) => s.status === 'done').length;
  return {
    product_id: product.id,
    product_slug: product.slug,
    plan: product.plan,
    done,
    total: counted.length,
    complete: done === counted.length,
    steps,
  };
}

/** The vendor checklist over a fixture's products. */
export function vendorChecklistFixture(
  me: VendorMeResponse,
  state: ChecklistFixtureState,
): VendorChecklistResponse {
  const products: VendorProductChecklistSummary[] = me.products.map((product) => {
    const { steps: _steps, ...summary } = productChecklistFixture(product, state);
    return summary;
  });
  const allProducts = products.every((p) => p.complete);
  const steps: VendorChecklistResponse['steps'] = [
    { key: 'company_details', status: state.company ? 'done' : 'todo', counts: true },
    { key: 'finish_products', status: allProducts ? 'done' : 'todo', counts: true },
    { key: 'invite_colleague', status: state.invited ? 'done' : 'optional', counts: false },
  ];
  const done = steps.filter((s) => s.counts && s.status === 'done').length;
  return { steps, done, total: 2, complete: done === 2, products };
}

/** The default Managed vendor: company checked, the primary product most of the
 *  way, the secondary untouched, a colleague invited. */
export const CHECKLIST_MANAGED_STATE: ChecklistFixtureState = {
  company: true,
  invited: true,
  products: {
    [PRIMARY_PRODUCT.id]: { details: true, list: true, claims: true, flows: false },
  },
};

/** Pilot ended: the vendor had started before its plan ended. */
export const CHECKLIST_PILOT_ENDED_STATE: ChecklistFixtureState = {
  company: true,
  invited: false,
  products: {
    [PRIMARY_PRODUCT.id]: { details: true, list: false, claims: false, flows: false },
  },
};

/** Mixed: a spread of scores, so the Products list shows every shape at once. */
export const CHECKLIST_MIXED_STATE: ChecklistFixtureState = {
  company: true,
  invited: false,
  products: Object.fromEntries(
    VENDOR_ME_MIXED_FIXTURE.products.map((p, i) => [
      p.id,
      {
        details: i % 4 !== 1,
        list: i % 3 === 2 || i === 8,
        claims: i % 2 === 0 || i === 8,
        flows: i === 2,
      },
    ]),
  ),
};

/** The seat roster for the active vendor account: the viewer (an OWNER, so the preview
 *  exercises the invite/remove controls), a member, and a banned seat with an
 *  unresolved email (the local degrade-to-null case). */
export const VENDOR_SEATS_FIXTURE: readonly VendorSeat[] = [
  {
    user_id: '00000000-0000-4000-8000-0000000052b1',
    display_name: 'Dana Ruiz',
    email: 'dana@summitbim.example.com',
    banned: false,
    created_at: '2026-06-04T14:00:00.000Z',
    is_self: true,
    owner: true,
  },
  {
    user_id: '00000000-0000-4000-8000-0000000052b2',
    display_name: 'Priya Natarajan',
    email: 'priya@summitbim.example.com',
    banned: false,
    created_at: '2026-06-12T09:00:00.000Z',
    is_self: false,
    owner: false,
  },
  {
    user_id: '00000000-0000-4000-8000-0000000052b3',
    display_name: null,
    email: null,
    banned: true,
    created_at: '2026-06-20T16:30:00.000Z',
    is_self: false,
    owner: false,
  },
];

/**
 * Pending invites for the §11a list — one per `resend_state`, so the preview and
 * the component specs render all three of the re-send control's states (AECI-927)
 * rather than only the happy one. A surface reviewed with two of its three states
 * unreachable is a surface reviewed at a third.
 */
export const VENDOR_SEAT_INVITES_FIXTURE: readonly ManageableSeatInvite[] = [
  {
    id: '00000000-0000-4000-8000-0000000052c1',
    email: 'jordan@summitbim.example.com',
    invited_by: 'Dana Ruiz',
    expires_at: '2099-01-01T00:00:00.000Z',
    created_at: '2026-08-20T10:00:00.000Z',
    // Never re-sent — the ordinary case, and the one where the control is live.
    last_sent_at: null,
    resend_state: 'ok',
  },
  {
    id: '00000000-0000-4000-8000-0000000052c2',
    email: 'agency@example.com',
    invited_by: 'Dana Ruiz',
    expires_at: '2099-01-01T00:00:00.000Z',
    created_at: '2026-08-20T10:00:00.000Z',
    // Re-sent moments ago: disabled, and the hint says waiting fixes it.
    last_sent_at: '2026-08-26T09:58:00.000Z',
    resend_state: 'cooling_down',
  },
  {
    id: '00000000-0000-4000-8000-0000000052c3',
    email: 'never-replies@example.com',
    invited_by: null,
    expires_at: '2099-01-01T00:00:00.000Z',
    created_at: '2026-08-14T10:00:00.000Z',
    // Out of sends: disabled permanently, and the hint has to point at
    // revoke-and-re-invite rather than at waiting.
    last_sent_at: '2026-08-24T10:00:00.000Z',
    resend_state: 'send_limit',
  },
];

/**
 * One claim routed to the company's owners (AECI-1368 / §11a.10), so the preview
 * shows the "Wants to join" list with its Accept and Decline controls. Every
 * optional field is filled, so the row renders at its fullest.
 */
export const VENDOR_PENDING_SEAT_CLAIMS_FIXTURE: readonly PendingSeatClaim[] = [
  {
    id: '00000000-0000-4000-8000-0000000052d1',
    submitter_name: 'Riley Chen',
    submitter_role: null,
    submitter_title: 'Integrations lead',
    submitter_email: 'riley@summitbim.example.com',
    submitter_linkedin_url: 'https://www.linkedin.com/in/riley-chen-example',
    comments: 'I maintain our Revit and Procore connectors and would like to keep them current.',
    created_at: '2026-08-24T15:00:00.000Z',
    routed_to_owners_at: '2026-08-24T15:00:00.000Z',
    context_product_name: 'Summit Coordinate',
  },
];

// ─── Attestations (AECI-606 / `STAGE_2_ATTESTATIONS_SPEC.md` §6) ─────────────

/**
 * The closed `data_object` vocabulary as `GET /api/vendor/data-objects` serves
 * it — an excerpt, in `display_order`.
 *
 * **Every slug is a real entry** from the governed closed list
 * (`docs/DATA_OBJECT_VOCABULARY.md` §4), for the same reason the trades fixture
 * above says so: the facet is find-only, and an invented slug is precisely the
 * state the vocabulary exists to prevent — a picker offering a term the server
 * will reject. Do not add a held-out term (`forms` or `safety-incidents`, §2):
 * neither is seeded, so neither would resolve. `transmittals` and
 * `materials-deliveries` never shipped under those slugs. They became
 * `correspondence` and `materials` (AECI-2351).
 */
/**
 * AECI-2345 (`STAGE_1_5_SPEC.md` §14.7b): the integrations filed on the fixture platform
 * (Summit Model Coordination) that its module, Summit Field Issues, can show under
 * "Through Summit Model Coordination". Each carries the one data object it moves, which
 * the preview fake matches against a list. `hiddenBy` marks a row whose partner already
 * has a direct row on the module, so ruling 10 hides it; the id is that direct row.
 */
export const VENDOR_SHARED_ROWS_FIXTURE: readonly (VendorSharedRow & {
  hiddenBy: string | null;
})[] = [
  {
    id: '00000000-0000-4000-8000-000000005301',
    name: 'Summit Model Coordination ↔ Procore',
    filed_on: {
      id: '00000000-0000-4000-8000-000000005201',
      slug: 'summit-model-coordination',
      name: 'Summit Model Coordination',
    },
    partner: { id: '00000000-0000-4000-8000-000000005311', slug: 'procore', name: 'Procore' },
    via: null,
    data_objects: [{ slug: 'rfis', name: 'RFIs' }],
    hiddenBy: null,
  },
  {
    id: '00000000-0000-4000-8000-000000005302',
    name: 'Summit Model Coordination → Bluebeam Revu',
    filed_on: {
      id: '00000000-0000-4000-8000-000000005201',
      slug: 'summit-model-coordination',
      name: 'Summit Model Coordination',
    },
    partner: {
      id: '00000000-0000-4000-8000-000000005312',
      slug: 'bluebeam-revu',
      name: 'Bluebeam Revu',
    },
    via: null,
    data_objects: [{ slug: 'punch-lists', name: 'Punch Lists' }],
    hiddenBy: '00000000-0000-4000-8000-000000005320',
  },
  {
    id: '00000000-0000-4000-8000-000000005303',
    name: 'Summit Model Coordination ↔ Acumatica',
    filed_on: {
      id: '00000000-0000-4000-8000-000000005201',
      slug: 'summit-model-coordination',
      name: 'Summit Model Coordination',
    },
    partner: { id: '00000000-0000-4000-8000-000000005313', slug: 'acumatica', name: 'Acumatica' },
    // AECI-2407: a connector-delivered pair, named by its connector in the preview.
    via: {
      id: '00000000-0000-4000-8000-000000005314',
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
    },
    data_objects: [{ slug: 'drawings', name: 'Drawings' }],
    hiddenBy: null,
  },
];

export const VENDOR_DATA_OBJECTS_FIXTURE: readonly DataObjectOption[] = [
  {
    slug: 'models',
    name: 'Models',
    description: 'BIM / 3D models exchanged between authoring and coordination tools.',
  },
  {
    slug: 'drawings',
    name: 'Drawings',
    description: '2D sheets and plans (DWG/PDF) shared across design and field tools.',
  },
  {
    slug: 'rfis',
    name: 'RFIs',
    description: 'Requests for information raised and answered across project teams.',
  },
  {
    slug: 'submittals',
    name: 'Submittals',
    description: 'Product data, shop drawings and samples routed for review.',
  },
  {
    slug: 'punch-lists',
    name: 'Punch Lists',
    description: 'Closeout items tracked to completion in the field.',
  },
  {
    slug: 'documents',
    name: 'Documents',
    description: 'General project documents and their revisions.',
  },
];

const OTHER_PROCORE = {
  id: '00000000-0000-4000-8000-000000005301',
  slug: 'procore',
  name: 'Procore',
  logo_url: null,
};

/** The counterpart on the connector-powered edge (AECI-705). Distinct from
 *  OTHER_PROCORE so a test can identify that card by its heading. */
const OTHER_ACUMATICA = {
  id: '00000000-0000-4000-8000-000000005303',
  slug: 'acumatica',
  name: 'Acumatica',
  logo_url: null,
};

const OTHER_AUTODESK_BUILD = {
  id: '00000000-0000-4000-8000-000000005302',
  slug: 'autodesk-build',
  name: 'Autodesk Build',
  logo_url: null,
};

const CONTEXT_PRIMARY = {
  id: PRIMARY_PRODUCT.id,
  slug: PRIMARY_PRODUCT.slug,
  name: PRIMARY_PRODUCT.name,
  logo_url: null,
};

const CONTEXT_SECONDARY = {
  id: SECONDARY_PRODUCT.id,
  slug: SECONDARY_PRODUCT.slug,
  name: SECONDARY_PRODUCT.name,
  logo_url: null,
};

const V_2026_1 = '00000000-0000-4000-8000-000000005401';
const V_2025_2 = '00000000-0000-4000-8000-000000005402';

/** Release labels for the caller's own endpoint products. Only these may stamp
 *  an attestation (§8.2) — the counterpart product's versions would be a 400,
 *  which is why the tab never fetches them. */
export const VENDOR_PRODUCT_VERSIONS_FIXTURE: Readonly<Record<string, readonly ProductVersion[]>> =
  {
    [PRIMARY_PRODUCT.id]: [
      {
        id: V_2025_2,
        product_id: PRIMARY_PRODUCT.id,
        label: '2025.2',
        released_at: '2025-09-01',
        sunset_at: null,
        sort_key: 20250200,
        created_at: '2025-09-01T00:00:00.000Z',
        updated_at: '2025-09-01T00:00:00.000Z',
      },
      {
        id: V_2026_1,
        product_id: PRIMARY_PRODUCT.id,
        label: '2026.1',
        released_at: '2026-03-15',
        sunset_at: null,
        sort_key: 20260100,
        created_at: '2026-03-15T00:00:00.000Z',
        updated_at: '2026-03-15T00:00:00.000Z',
      },
    ],
    [SECONDARY_PRODUCT.id]: [],
  };

/**
 * The attestable surface. Deliberately covers every state the §6 tab has to
 * render, because the preview is where this gets reviewed:
 *
 *  - all four `agreement` states, including a `conflict` whose counterparty note
 *    is visible (§6: a conflict must be legible from the vendor's side);
 *  - an `origin: 'aeci'` claim the vendor has not voted on;
 *  - a claim carrying a note **and** both version stamps, which is the fixture
 *    the PUT-replaces regression test needs;
 *  - an integration where the caller owns BOTH endpoints — `mine` has two
 *    entries and it must still read `single_source`, because one company is one
 *    voter no matter how many slots it fills;
 *  - an integration where the caller owns `vendor_b` only, so the direction
 *    framing is reviewable in the preview and not only in a unit test;
 *  - an integration with no claims at all, for the per-card empty state;
 *  - a null `name` and a null `mechanism_kind`, for the nullable paths;
 *  - a connector-powered edge (AECI-705), which is listed but not attestable.
 */
const INTEGRATION_PROCORE: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005310',
  name: 'Summit Model Coordination ↔ Procore',
  mechanism_kind: 'native',
  mechanism_name: 'Native connector',
  attestable: true,
  // AECI-1007: the caller has set its own listing link on this edge, so the
  // preview shows the filled state beside the empty docs field.
  own_links: {
    listing_url: 'https://summitbim.example.com/integrations/procore',
    docs_url: null,
  },
  // AECI-1008: the non-owner fixture with real values, so the contest form's
  // "On record now" line and every field control have something to show.
  // Procore is on record as the owner; the caller (Summit) is not.
  is_owner: false,
  owner: PROCORE_VENDOR,
  retired_at: null,
  retired_by: null,
  contestable_fields: {
    name: 'Summit Model Coordination ↔ Procore',
    mechanism_kind: 'native',
    mechanism_name: 'Native connector',
    direction: 'both',
    description: 'Syncs coordination issues and RFIs between Summit and Procore projects.',
    listing_url: 'https://marketplace.procore.com/apps/summit-model-coordination',
    docs_url: null,
    website: 'https://summitbim.example.com/procore',
    mechanism_url: null,
    pricing_model: 'Included',
    maturity: 'GA',
    owner: PROCORE_VENDOR.id,
  },
  endpoint_vendors: [PROCORE_VENDOR, SUMMIT_VENDOR],
  // AECI-1006: Procore claimed it, so the card reads "Offered by Procore" and a
  // contest from the caller goes to Procore.
  claimed_at: '2026-09-10T09:00:00.000Z',
  powered_by: null,
  context_product: CONTEXT_PRIMARY,
  other_product: OTHER_PROCORE,
  slots: ['vendor_a'],
  claims: [
    {
      id: '00000000-0000-4000-8000-000000005321',
      integration_id: '00000000-0000-4000-8000-000000005310',
      data_object_slug: 'models',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'Models',
      direction: 'outbound',
      // Nobody has voted, and the claim came from AECi's own curation.
      agreement: 'unverified',
      origin: 'aeci',
      mine: [],
      counterparty: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005322',
      integration_id: '00000000-0000-4000-8000-000000005310',
      data_object_slug: 'rfis',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'RFIs',
      direction: 'outbound',
      // One voter. Never `confirmed` — the counterparty's silence is not assent.
      agreement: 'single_source',
      origin: 'vendor',
      mine: [
        {
          slot: 'vendor_a',
          asserted: true,
          note: 'Only for RFIs created after 2025.',
          introduced_version_id: V_2025_2,
          deprecated_version_id: null,
          updated_at: '2026-08-01T10:00:00.000Z',
        },
      ],
      counterparty: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005323',
      integration_id: '00000000-0000-4000-8000-000000005310',
      data_object_slug: 'submittals',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'Submittals',
      direction: 'inbound',
      agreement: 'confirmed',
      origin: 'vendor',
      mine: [
        {
          slot: 'vendor_a',
          asserted: true,
          note: null,
          introduced_version_id: null,
          deprecated_version_id: null,
          updated_at: '2026-08-02T10:00:00.000Z',
        },
      ],
      counterparty: { asserted: true, note: 'Two-way since our 2026 release.' },
    },
    {
      id: '00000000-0000-4000-8000-000000005324',
      integration_id: '00000000-0000-4000-8000-000000005310',
      data_object_slug: 'drawings',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'Drawings',
      direction: 'both',
      agreement: 'conflict',
      origin: 'vendor',
      mine: [
        {
          slot: 'vendor_a',
          asserted: true,
          note: 'Sheets sync both ways through the coordination workspace.',
          introduced_version_id: V_2026_1,
          deprecated_version_id: null,
          updated_at: '2026-08-05T10:00:00.000Z',
        },
      ],
      counterparty: { asserted: false, note: 'We do not ingest sheets from this tool.' },
    },
  ],
};

const INTEGRATION_BOTH_ENDPOINTS: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005311',
  name: null,
  mechanism_kind: 'api',
  mechanism_name: null,
  attestable: true,
  own_links: EMPTY_SIDE_LINKS,
  ...NOT_OWNER,
  powered_by: null,
  context_product: CONTEXT_PRIMARY,
  other_product: CONTEXT_SECONDARY,
  slots: ['vendor_a', 'vendor_b'],
  claims: [
    {
      id: '00000000-0000-4000-8000-000000005331',
      integration_id: '00000000-0000-4000-8000-000000005311',
      data_object_slug: 'punch-lists',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'Punch Lists',
      direction: 'both',
      // TWO attestations, ONE voter: the agreement engine dedupes by attesting
      // vendor, so owning both endpoints cannot manufacture `confirmed`.
      agreement: 'single_source',
      origin: 'vendor',
      mine: [
        {
          slot: 'vendor_a',
          asserted: true,
          note: 'Rolls up into the coordination model.',
          introduced_version_id: V_2026_1,
          deprecated_version_id: null,
          updated_at: '2026-08-06T10:00:00.000Z',
        },
        {
          slot: 'vendor_b',
          asserted: true,
          note: 'Rolls up into the coordination model.',
          introduced_version_id: null,
          deprecated_version_id: null,
          updated_at: '2026-08-06T10:00:00.000Z',
        },
      ],
      counterparty: null,
    },
  ],
};

const INTEGRATION_VENDOR_B: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005312',
  name: 'Autodesk Build ↔ Summit Field Issues',
  mechanism_kind: 'marketplace-app',
  mechanism_name: 'Autodesk App Store listing',
  attestable: true,
  own_links: EMPTY_SIDE_LINKS,
  // AECI-1008: the caller BUILT this one, so the card shows no contest action and
  // other vendors' contests about it arrive in the caller's Messages inbox.
  ...NOT_OWNER,
  is_owner: true,
  owner: SUMMIT_VENDOR,
  endpoint_vendors: [AUTODESK_VENDOR, SUMMIT_VENDOR],
  // AECI-1006: the owner has not claimed it yet, so the card offers Claim, and
  // the preview's claim then opens the edit form. Real values so the form's
  // controls start at something (direction framed from endpoint B).
  claimed_at: null,
  contestable_fields: {
    name: 'Autodesk Build ↔ Summit Field Issues',
    mechanism_kind: 'marketplace-app',
    mechanism_name: 'Autodesk App Store listing',
    direction: 'inbound',
    description: 'Pulls field issues from Autodesk Build into Summit Field Issues.',
    listing_url: 'https://apps.autodesk.com/summit-field-issues',
    docs_url: null,
    website: null,
    mechanism_url: null,
    pricing_model: null,
    maturity: 'Beta',
    owner: SUMMIT_VENDOR.id,
  },
  powered_by: null,
  // The caller holds endpoint B here, so `context_product` is still ITS product
  // and `direction` is still framed outward from it. Nothing in the UI may reach
  // for `source`/`target`.
  context_product: CONTEXT_SECONDARY,
  other_product: OTHER_AUTODESK_BUILD,
  slots: ['vendor_b'],
  claims: [
    {
      id: '00000000-0000-4000-8000-000000005341',
      integration_id: '00000000-0000-4000-8000-000000005312',
      data_object_slug: 'documents',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'Documents',
      direction: 'inbound',
      agreement: 'unverified',
      origin: 'aeci',
      mine: [],
      counterparty: null,
    },
  ],
};

const INTEGRATION_NO_CLAIMS: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005313',
  name: null,
  mechanism_kind: null,
  mechanism_name: null,
  attestable: true,
  own_links: EMPTY_SIDE_LINKS,
  ...NOT_OWNER,
  powered_by: null,
  context_product: CONTEXT_SECONDARY,
  other_product: OTHER_PROCORE,
  slots: ['vendor_a'],
  claims: [],
};

/**
 * A connector-powered edge (AECI-705 / §14): the vendor owns an endpoint, so the
 * row is listed, but `attestable: false` makes the whole card read-only.
 *
 * `powered_by` is populated because the named branch of the copy is the one worth
 * reviewing in the preview. The unnamed branch, which falls back to
 * `mechanism_name`, is the majority in production (53 of 132 powered edges have
 * no promoted connector product to link to) and is covered by the component spec.
 */
const INTEGRATION_CONNECTOR_POWERED: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005314',
  name: 'Summit Model Coordination ↔ Acumatica',
  mechanism_kind: 'iPaaS',
  mechanism_name: 'Agave ERP Sync',
  attestable: false,
  own_links: EMPTY_SIDE_LINKS,
  ...NOT_OWNER,
  powered_by: {
    id: '00000000-0000-4000-8000-0000000053a0',
    slug: 'agave-erp-sync',
    name: 'Agave ERP Sync',
    logo_url: null,
  },
  context_product: CONTEXT_PRIMARY,
  other_product: OTHER_ACUMATICA,
  slots: ['vendor_a'],
  claims: [
    {
      id: '00000000-0000-4000-8000-000000005351',
      integration_id: '00000000-0000-4000-8000-000000005314',
      data_object_slug: 'invoices',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'Invoices',
      direction: 'outbound',
      // Stays the AECi-curated state, and structurally cannot leave it: no
      // vendor attestation can be created on a powered edge.
      agreement: 'unverified',
      origin: 'aeci',
      mine: [],
      counterparty: null,
    },
  ],
};

/**
 * A SECOND integration between the same two products as {@link INTEGRATION_PROCORE}
 * (AECI-999): native plus a connector. `integrations` has no unique index on the
 * endpoint pair, so this is legal, and it is the only fixture that renders the
 * drill-down's nested middle level. Every other counterpart has one integration
 * and skips straight to its data flows.
 */
const INTEGRATION_PROCORE_VIA_CONNECTOR: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005315',
  name: 'Summit Model Coordination ↔ Procore (Kroo Connector)',
  mechanism_kind: 'iPaaS',
  mechanism_name: 'Kroo Connector',
  attestable: false,
  own_links: EMPTY_SIDE_LINKS,
  ...NOT_OWNER,
  powered_by: {
    id: '00000000-0000-4000-8000-0000000053a1',
    slug: 'kroo-connector',
    name: 'Kroo Connector',
    logo_url: null,
  },
  context_product: CONTEXT_PRIMARY,
  other_product: OTHER_PROCORE,
  slots: ['vendor_a'],
  claims: [
    {
      id: '00000000-0000-4000-8000-000000005361',
      integration_id: '00000000-0000-4000-8000-000000005315',
      data_object_slug: 'budgets',
      ...CLAIM_DETAIL_DEFAULTS,
      data_object_name: 'Budgets',
      direction: 'both',
      agreement: 'unverified',
      origin: 'aeci',
      mine: [],
      counterparty: null,
    },
  ],
};

/**
 * A row the OTHER endpoint's owner has retired (AECI-1010). Listed for the caller,
 * read-only and marked retired, which is what the retire notification lands on.
 *
 * Deliberately NOT in {@link VENDOR_INTEGRATIONS_FIXTURE}: the drill-down specs count
 * its groups. The preview API appends it, so `/preview/vendor-dashboard` shows it.
 */
export const INTEGRATION_RETIRED_BY_OTHER: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005316',
  name: 'Summit Field Issues ↔ Procore Quality',
  mechanism_kind: 'api',
  mechanism_name: null,
  attestable: true,
  ...NOT_OWNER,
  owner: PROCORE_VENDOR,
  endpoint_vendors: [PROCORE_VENDOR, SUMMIT_VENDOR],
  claimed_at: '2026-09-02T00:00:00.000Z',
  retired_at: '2026-09-18T00:00:00.000Z',
  retired_by: 'owner',
  own_links: EMPTY_SIDE_LINKS,
  powered_by: null,
  context_product: CONTEXT_SECONDARY,
  other_product: OTHER_PROCORE,
  slots: ['vendor_a'],
  claims: [],
};

/**
 * A row the CALLER owns that AEC Integrations retired (AECI-1046). The owner sees
 * "Retired by AEC Integrations" and no Restore: only an admin restores an admin
 * retire. Appended by the preview API, like {@link INTEGRATION_RETIRED_BY_OTHER}.
 */
export const INTEGRATION_RETIRED_BY_AECI: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005317',
  name: 'Summit Field Issues ↔ Acumatica Projects',
  mechanism_kind: 'api',
  mechanism_name: null,
  attestable: true,
  ...NOT_OWNER,
  is_owner: true,
  owner: SUMMIT_VENDOR,
  endpoint_vendors: [SUMMIT_VENDOR],
  claimed_at: '2026-09-03T00:00:00.000Z',
  retired_at: '2026-09-21T00:00:00.000Z',
  retired_by: 'aeci',
  own_links: EMPTY_SIDE_LINKS,
  powered_by: null,
  context_product: CONTEXT_SECONDARY,
  other_product: OTHER_ACUMATICA,
  slots: ['vendor_a'],
  claims: [],
};

/**
 * A connector-delivered row the CALLER owns and has claimed (AECI-1090, the
 * AECI-1040 owner carve-out). The owner sees "Edit details" on any plan (ruling 14,
 * AECI-1663), and the form leaves out the frozen type. Appended by the preview API,
 * like {@link INTEGRATION_RETIRED_BY_AECI}, because the drill-down specs count the
 * shared fixture's groups.
 */
export const INTEGRATION_CONNECTOR_OWNED: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-00000000531b',
  name: 'Summit Model Coordination ↔ Acumatica (Agave)',
  mechanism_kind: 'iPaaS',
  mechanism_name: 'Agave ERP Sync',
  attestable: false,
  ...NOT_OWNER,
  is_owner: true,
  owner: SUMMIT_VENDOR,
  endpoint_vendors: [SUMMIT_VENDOR],
  claimed_at: '2026-09-23T00:00:00.000Z',
  contestable_fields: {
    name: 'Summit Model Coordination ↔ Acumatica (Agave)',
    mechanism_kind: 'iPaaS',
    mechanism_name: 'Agave ERP Sync',
    direction: 'outbound',
    description: 'Sends model quantities to Acumatica job costing through Agave.',
    listing_url: null,
    docs_url: 'https://summitbim.example.com/docs/agave',
    website: 'https://summitbim.example.com/agave',
    mechanism_url: null,
    pricing_model: 'Subscription',
    maturity: 'Beta',
    owner: SUMMIT_VENDOR.id,
  },
  own_links: EMPTY_SIDE_LINKS,
  powered_by: {
    id: '00000000-0000-4000-8000-0000000053a0',
    slug: 'agave-erp-sync',
    name: 'Agave ERP Sync',
    logo_url: null,
  },
  context_product: CONTEXT_PRIMARY,
  other_product: OTHER_ACUMATICA,
  slots: ['vendor_a'],
  claims: [],
};

export const VENDOR_INTEGRATIONS_FIXTURE: ListVendorIntegrationsResponse = {
  integrations: [
    INTEGRATION_PROCORE,
    INTEGRATION_BOTH_ENDPOINTS,
    INTEGRATION_VENDOR_B,
    INTEGRATION_NO_CLAIMS,
    INTEGRATION_CONNECTOR_POWERED,
    // Last, so every index-based spec reference to the entries above holds.
    INTEGRATION_PROCORE_VIA_CONNECTOR,
  ],
  owned: [],
  counterpart_added_unanswered: 0,
};

/** A vendor whose products carry no integrations. The API returns exactly this
 *  — a 200 with an empty list, never a 404. */
export const VENDOR_INTEGRATIONS_EMPTY_FIXTURE: ListVendorIntegrationsResponse = {
  integrations: [],
  owned: [],
  counterpart_added_unanswered: 0,
};

/**
 * A connector-delivered row the CALLER owns, unclaimed (AECI-1089). It sits on the
 * attestable list because Summit makes one endpoint, so its card shows Claim on any
 * plan (ruling 14, AECI-1663). Appended by the preview API, like
 * {@link INTEGRATION_RETIRED_BY_AECI}.
 */
export const INTEGRATION_OWNED_VIA_CONNECTOR: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-000000005318',
  name: 'Summit Model Coordination ↔ Sage Intacct (Summit Sync)',
  mechanism_kind: 'iPaaS',
  mechanism_name: 'Summit Sync',
  attestable: false,
  ...NOT_OWNER,
  is_owner: true,
  owner: SUMMIT_VENDOR,
  endpoint_vendors: [SUMMIT_VENDOR],
  own_links: EMPTY_SIDE_LINKS,
  powered_by: null,
  context_product: CONTEXT_PRIMARY,
  other_product: {
    id: '00000000-0000-4000-8000-000000005306',
    slug: 'sage-intacct',
    name: 'Sage Intacct',
    logo_url: null,
  },
  slots: ['vendor_a'],
  claims: [],
};

/**
 * The vendor's owned rows outside the attestable list (AECI-1089): two evidenced
 * pairs on the primary product, one unclaimed and one claimed. `owned` on
 * `GET /api/vendor/integrations`. Kept out of {@link VENDOR_INTEGRATIONS_FIXTURE} so
 * the specs that count that list are unaffected; the preview API adds them.
 */
export const VENDOR_OWNED_INTEGRATIONS_FIXTURE: readonly OwnedIntegration[] = [
  {
    id: '00000000-0000-4000-8000-000000005319',
    sync_service: false,
    flows_editable: false,
    flows: [],
    anchor: 'evidenced_pair',
    pricing_url: null,
    name: 'Summit Model Coordination and Procore via Agave',
    mechanism_kind: null,
    mechanism_name: null,
    product_a: CONTEXT_PRIMARY,
    product_b: OTHER_PROCORE,
    connector: {
      id: '00000000-0000-4000-8000-0000000053a0',
      slug: 'agave-erp-sync',
      name: 'Agave ERP Sync',
      logo_url: null,
    },
    connector_powered: true,
    claimed_at: null,
    retired_at: null,
    retired_by: null,
    contestable_fields: {
      ...EMPTY_CONTESTABLE_FIELDS,
      name: 'Summit Model Coordination and Procore via Agave',
      owner: SUMMIT_VENDOR.id,
    },
  },
  {
    id: '00000000-0000-4000-8000-00000000531a',
    sync_service: false,
    flows_editable: false,
    flows: [],
    anchor: 'evidenced_pair',
    pricing_url: null,
    name: null,
    mechanism_kind: null,
    mechanism_name: null,
    product_a: CONTEXT_PRIMARY,
    product_b: OTHER_AUTODESK_BUILD,
    connector: {
      id: '00000000-0000-4000-8000-0000000053a1',
      slug: 'kroo-connector',
      name: 'Kroo Connector',
      logo_url: null,
    },
    connector_powered: true,
    claimed_at: '2026-09-22T00:00:00.000Z',
    retired_at: null,
    retired_by: null,
    // AECI-1090: the values the owner's edit form starts from. A pair has no type,
    // and `direction` is framed against product_a.
    contestable_fields: {
      ...EMPTY_CONTESTABLE_FIELDS,
      name: 'Summit Model Coordination and Autodesk Build via Kroo',
      mechanism_name: 'Kroo Connector',
      direction: 'outbound',
      description: 'Sends coordination issues to Autodesk Build through Kroo.',
      website: 'https://summitbim.example.com/kroo',
      pricing_model: 'Subscription',
      maturity: 'GA',
      owner: SUMMIT_VENDOR.id,
    },
  },
];

/**
 * The §7 detector ledger as the in-portal list reads it.
 *
 * All four detectors can appear. `claim-denied` joined the vendor-visible set in
 * AECI-961: it emits an ops finding (`vendorId: null`, unreachable here) AND a
 * counterparty finding addressed to a real vendor, so a fixture for it is not a
 * lie the way an `aeci-denied` fixture would have been.
 */
export const VENDOR_NOTIFICATIONS_FIXTURE: readonly VendorAttestationNotification[] = [
  {
    id: '00000000-0000-4000-8000-000000005351',
    detector: 'open-conflict',
    claim_id: '00000000-0000-4000-8000-000000005324',
    integration_id: INTEGRATION_PROCORE.id,
    data_object: { slug: 'drawings', name: 'Drawings' },
    counterpart_product: { slug: 'procore', name: 'Procore' },
    pair_path: '/products/procore/integrations/summit-model-coordination',
    created_at: '2026-08-06T08:00:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000005352',
    detector: 'silent-counterparty',
    claim_id: '00000000-0000-4000-8000-000000005322',
    integration_id: INTEGRATION_PROCORE.id,
    data_object: { slug: 'rfis', name: 'RFIs' },
    counterpart_product: { slug: 'procore', name: 'Procore' },
    pair_path: '/products/procore/integrations/summit-model-coordination',
    created_at: '2026-07-30T08:00:00.000Z',
  },
  {
    // The tolerant-mapper degrade case: an older row whose snapshot no longer
    // carries every field. It must still render, not disappear or throw.
    id: '00000000-0000-4000-8000-000000005353',
    detector: 'stale-version',
    claim_id: '00000000-0000-4000-8000-000000005331',
    integration_id: INTEGRATION_BOTH_ENDPOINTS.id,
    data_object: null,
    counterpart_product: null,
    pair_path: null,
    created_at: '2026-06-15T08:00:00.000Z',
  },
];

/** Days from now, as ISO. The protest fixtures (AECI-1009) sit relative to the
 *  real clock so the preview always shows a window that is open. */
const daysFromNow = (days: number): string =>
  new Date(Date.now() + days * 86_400_000).toISOString();

/**
 * Field contests (AECI-1008 / §11b), both sides of `GET /api/vendor/contests`.
 *
 *  - **Received**: one open contest from Autodesk on the integration the caller
 *    built ({@link INTEGRATION_VENDOR_B}), so the owner inbox renders its Accept
 *    and Decline controls in the preview. Owner routing is live in production
 *    for claimed integrations since AECI-1005; the fixture shows that surface.
 *  - **Submitted**: one open (with AECi), one declined with a note, and one
 *    accepted, so every submitter-side pill and the decision note render.
 *  - **Protests (AECI-1009)**: a received contest with an open protest waiting for
 *    the owner's reply, a submitted owner decline still inside its 30-day window
 *    (the protest form), and a submitted contest whose protest AECi decided for
 *    the owner (the cooldown line).
 */
export const VENDOR_CONTESTS_FIXTURE: ListVendorContestsResponse = {
  received: [
    {
      id: '00000000-0000-4000-8000-000000005c01',
      integration_id: INTEGRATION_VENDOR_B.id,
      anchor: 'integration',
      integration_name: INTEGRATION_VENDOR_B.name,
      context_product: CONTEXT_SECONDARY,
      other_product: OTHER_AUTODESK_BUILD,
      field: 'docs_url',
      current_value: null,
      proposed_value: 'https://aps.autodesk.com/docs/summit-field-issues',
      current_label: null,
      proposed_label: null,
      reason: 'Our App Store listing links to this page as the setup guide.',
      routed_to: 'owner',
      status: 'open',
      submitter_vendor: AUTODESK_VENDOR,
      owner_vendor: SUMMIT_VENDOR,
      decision_note: null,
      decided_at: null,
      created_at: '2026-09-15T09:30:00.000Z',
      updated_at: '2026-09-15T09:30:00.000Z',
      protest: null,
      protest_opens_at: null,
      protest_closes_at: null,
      protest_basis: null,
      cooldown_until: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005c02',
      integration_id: INTEGRATION_VENDOR_B.id,
      anchor: 'integration',
      integration_name: INTEGRATION_VENDOR_B.name,
      context_product: CONTEXT_SECONDARY,
      other_product: OTHER_AUTODESK_BUILD,
      field: 'name',
      current_value: INTEGRATION_VENDOR_B.name,
      proposed_value: 'Autodesk Build Issues Sync',
      current_label: null,
      proposed_label: null,
      reason: 'Autodesk lists it under this name in the App Store.',
      routed_to: 'owner',
      status: 'declined',
      submitter_vendor: AUTODESK_VENDOR,
      owner_vendor: SUMMIT_VENDOR,
      decision_note: 'Our release notes use the current name.',
      decided_at: daysFromNow(-6),
      created_at: daysFromNow(-9),
      updated_at: daysFromNow(-2),
      protest: {
        status: 'open',
        basis: 'declined',
        reason:
          'The App Store listing and the setup guide both use the longer name, and customers search for it.',
        evidence_urls: ['https://apps.autodesk.com/example-listing'],
        protested_at: daysFromNow(-2),
        reply_due_at: daysFromNow(12),
        reply: null,
        reply_evidence_urls: [],
        replied_at: null,
        decision_note: null,
        decided_at: null,
      },
      protest_opens_at: null,
      protest_closes_at: null,
      protest_basis: null,
      cooldown_until: null,
    },
  ],
  submitted: [
    {
      id: '00000000-0000-4000-8000-000000005c11',
      integration_id: INTEGRATION_PROCORE.id,
      anchor: 'integration',
      integration_name: INTEGRATION_PROCORE.name,
      context_product: CONTEXT_PRIMARY,
      other_product: OTHER_PROCORE,
      field: 'pricing_model',
      current_value: 'Included',
      proposed_value: 'Included with a Summit Pro plan',
      current_label: null,
      proposed_label: null,
      reason: 'The connector is only available on the Pro plan since 2026.1.',
      routed_to: 'aeci',
      status: 'open',
      submitter_vendor: SUMMIT_VENDOR,
      owner_vendor: PROCORE_VENDOR,
      decision_note: null,
      decided_at: null,
      created_at: '2026-09-16T14:00:00.000Z',
      updated_at: '2026-09-16T14:00:00.000Z',
      protest: null,
      protest_opens_at: null,
      protest_closes_at: null,
      protest_basis: null,
      cooldown_until: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005c12',
      integration_id: INTEGRATION_PROCORE.id,
      anchor: 'integration',
      integration_name: INTEGRATION_PROCORE.name,
      context_product: CONTEXT_PRIMARY,
      other_product: OTHER_PROCORE,
      field: 'owner',
      current_value: PROCORE_VENDOR.id,
      proposed_value: SUMMIT_VENDOR.id,
      current_label: PROCORE_VENDOR.name,
      proposed_label: SUMMIT_VENDOR.name,
      reason: 'We built and maintain this connector.',
      routed_to: 'aeci',
      status: 'declined',
      submitter_vendor: SUMMIT_VENDOR,
      owner_vendor: PROCORE_VENDOR,
      decision_note:
        'Procore lists this as their own marketplace app. Send us a link if that is wrong.',
      decided_at: '2026-09-10T11:00:00.000Z',
      created_at: '2026-09-08T10:00:00.000Z',
      updated_at: '2026-09-10T11:00:00.000Z',
      protest: null,
      protest_opens_at: null,
      protest_closes_at: null,
      protest_basis: null,
      cooldown_until: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005c13',
      integration_id: INTEGRATION_NO_CLAIMS.id,
      anchor: 'integration',
      integration_name: null,
      context_product: CONTEXT_SECONDARY,
      other_product: OTHER_PROCORE,
      field: 'mechanism_kind',
      current_value: null,
      proposed_value: 'api',
      current_label: null,
      proposed_label: null,
      reason: 'It uses the Procore REST API.',
      routed_to: 'aeci',
      status: 'accepted',
      submitter_vendor: SUMMIT_VENDOR,
      owner_vendor: null,
      decision_note: null,
      decided_at: '2026-09-02T08:00:00.000Z',
      created_at: '2026-09-01T08:00:00.000Z',
      updated_at: '2026-09-02T08:00:00.000Z',
      protest: null,
      protest_opens_at: null,
      protest_closes_at: null,
      protest_basis: null,
      cooldown_until: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005c14',
      integration_id: INTEGRATION_PROCORE.id,
      anchor: 'integration',
      integration_name: INTEGRATION_PROCORE.name,
      context_product: CONTEXT_PRIMARY,
      other_product: OTHER_PROCORE,
      field: 'docs_url',
      current_value: 'https://support.procore.com/old-guide',
      proposed_value: 'https://support.procore.com/summit-setup',
      current_label: null,
      proposed_label: null,
      reason: 'The old guide was retired in August.',
      routed_to: 'owner',
      status: 'declined',
      submitter_vendor: SUMMIT_VENDOR,
      owner_vendor: PROCORE_VENDOR,
      decision_note: 'The old guide still redirects correctly.',
      decided_at: daysFromNow(-3),
      created_at: daysFromNow(-8),
      updated_at: daysFromNow(-3),
      protest: null,
      protest_opens_at: daysFromNow(-3),
      protest_closes_at: daysFromNow(27),
      protest_basis: 'declined',
      cooldown_until: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005c15',
      integration_id: INTEGRATION_PROCORE.id,
      anchor: 'integration',
      integration_name: INTEGRATION_PROCORE.name,
      context_product: CONTEXT_PRIMARY,
      other_product: OTHER_PROCORE,
      field: 'maturity',
      current_value: 'Beta',
      proposed_value: 'Generally available',
      current_label: null,
      proposed_label: null,
      reason: 'It left beta in 2026.2.',
      routed_to: 'owner',
      status: 'declined',
      submitter_vendor: SUMMIT_VENDOR,
      owner_vendor: PROCORE_VENDOR,
      decision_note: 'Our side of the connector is still in beta.',
      decided_at: '2026-08-20T10:00:00.000Z',
      created_at: '2026-08-15T10:00:00.000Z',
      updated_at: daysFromNow(-5),
      protest: {
        status: 'rejected',
        basis: 'declined',
        reason: 'Our release notes call it generally available.',
        evidence_urls: [],
        protested_at: '2026-08-25T10:00:00.000Z',
        reply_due_at: '2026-09-08T10:00:00.000Z',
        reply: 'The Procore half is still gated behind a beta flag.',
        reply_evidence_urls: [],
        replied_at: '2026-08-27T10:00:00.000Z',
        decision_note:
          'Both products have to be generally available for the integration to be. Procore says its half is not.',
        decided_at: daysFromNow(-5),
      },
      protest_opens_at: null,
      protest_closes_at: null,
      protest_basis: null,
      cooldown_until: daysFromNow(85),
    },
  ],
};

export const VENDOR_CONTESTS_EMPTY_FIXTURE: ListVendorContestsResponse = {
  submitted: [],
  received: [],
};

/** AECi override rows in the notification archive (AECI-1159 / §11d): one per
 *  event, so the preview's Messages shows each with its reason. Kept apart from
 *  {@link VENDOR_NOTIFICATIONS_FIXTURE} so specs counting attestation rows are
 *  unaffected. */
export const VENDOR_OVERRIDE_NOTIFICATIONS_FIXTURE: readonly VendorAeciOverrideNotification[] = [
  {
    kind: 'aeci_override',
    id: '00000000-0000-4000-8000-000000005d01',
    event: 'field_overridden',
    reason: 'The vendor at the other end showed the integration was renamed in its 2026.2 release.',
    integration_id: INTEGRATION_VENDOR_B.id,
    integration_name: INTEGRATION_VENDOR_B.name,
    field: 'name',
    pair_path: '/products/summit-field-issues/integrations/autodesk-build',
    logo_subject: null,
    logo_cleared: false,
    seat_name: null,
    record_subject: null,
    value: null,
    license_product: null,
    hide_kind: null,
    hide_clear_kind: null,
    data_object_name: null,
    source_url: null,
    flow_redirected: false,
    move_from_product: null,
    move_to_product: null,
    created_at: daysFromNow(-1),
  },
  {
    kind: 'aeci_override',
    id: '00000000-0000-4000-8000-000000005d02',
    event: 'logo_overridden',
    reason: 'The uploaded logo belonged to a different company.',
    integration_id: null,
    integration_name: null,
    field: null,
    pair_path: null,
    logo_subject: { type: 'vendor', slug: 'summit-software', name: 'Summit Software' },
    logo_cleared: false,
    seat_name: null,
    record_subject: null,
    value: null,
    license_product: null,
    hide_kind: null,
    hide_clear_kind: null,
    data_object_name: null,
    source_url: null,
    flow_redirected: false,
    move_from_product: null,
    move_to_product: null,
    created_at: daysFromNow(-3),
  },
  {
    kind: 'aeci_override',
    id: '00000000-0000-4000-8000-000000005d03',
    event: 'seat_revoked',
    reason: 'Your company told us this person left.',
    integration_id: null,
    integration_name: null,
    field: null,
    pair_path: null,
    logo_subject: null,
    logo_cleared: false,
    seat_name: 'Pat Example',
    record_subject: null,
    value: null,
    license_product: null,
    hide_kind: null,
    hide_clear_kind: null,
    data_object_name: null,
    source_url: null,
    flow_redirected: false,
    move_from_product: null,
    move_to_product: null,
    created_at: daysFromNow(-5),
  },
  {
    kind: 'aeci_override',
    id: '00000000-0000-4000-8000-000000005d04',
    event: 'license_revoked',
    reason: 'The invoice for this subscription was not paid.',
    integration_id: null,
    integration_name: null,
    field: null,
    pair_path: null,
    logo_subject: null,
    logo_cleared: false,
    seat_name: null,
    record_subject: null,
    value: null,
    license_product: { slug: 'summit-field-issues', name: 'Summit Field Issues' },
    hide_kind: null,
    hide_clear_kind: null,
    data_object_name: null,
    source_url: null,
    flow_redirected: false,
    move_from_product: null,
    move_to_product: null,
    created_at: daysFromNow(-6),
  },
];

/** Contest rows in the notification archive (AECI-1008): one per viewpoint the
 *  preview vendor can hold. Kept apart from {@link VENDOR_NOTIFICATIONS_FIXTURE}
 *  so specs counting attestation rows are unaffected. */
export const VENDOR_CONTEST_NOTIFICATIONS_FIXTURE: readonly VendorContestNotification[] = [
  {
    kind: 'contest',
    id: '00000000-0000-4000-8000-000000005c23',
    event: 'protested',
    contest_id: '00000000-0000-4000-8000-000000005c02',
    integration_id: INTEGRATION_VENDOR_B.id,
    integration_name: INTEGRATION_VENDOR_B.name,
    field: 'name',
    pair_path: '/products/summit-field-issues/integrations/autodesk-build',
    created_at: daysFromNow(-2),
    recipient_role: null,
    protest_closes_at: null,
    reply_due_at: daysFromNow(12),
    cooldown_until: null,
  },
  {
    kind: 'contest',
    id: '00000000-0000-4000-8000-000000005c21',
    event: 'submitted',
    contest_id: '00000000-0000-4000-8000-000000005c01',
    integration_id: INTEGRATION_VENDOR_B.id,
    integration_name: INTEGRATION_VENDOR_B.name,
    field: 'docs_url',
    pair_path: '/products/summit-field-issues/integrations/autodesk-build',
    created_at: '2026-09-15T09:30:00.000Z',
    recipient_role: null,
    protest_closes_at: null,
    reply_due_at: null,
    cooldown_until: null,
  },
  {
    kind: 'contest',
    id: '00000000-0000-4000-8000-000000005c22',
    event: 'declined',
    contest_id: '00000000-0000-4000-8000-000000005c12',
    integration_id: INTEGRATION_PROCORE.id,
    integration_name: INTEGRATION_PROCORE.name,
    field: 'owner',
    pair_path: '/products/procore/integrations/summit-model-coordination',
    created_at: '2026-09-10T11:00:00.000Z',
    recipient_role: null,
    protest_closes_at: null,
    reply_due_at: null,
    cooldown_until: null,
  },
];

// ─── Connectors (AECI-1013) ──────────────────────────────────────────────────

const link = (n: string, slug: string, name: string) => ({
  id: `00000000-0000-4000-8000-00000000${n}`,
  slug,
  name,
  logo_url: null,
});

const KROO_LINK = link('5501', 'kroo-connector', 'Kroo Connector');
const AQUIFER_LINK = link('5502', 'aquifer', 'Aquifer');

/**
 * `GET /api/vendor/products/:id/connectors`, keyed by product id. The primary
 * product models both tiers under one connector plus a reach-only connector; the
 * secondary product has none, which is the common case and renders nothing.
 */
export const VENDOR_PRODUCT_CONNECTORS_FIXTURE: Readonly<
  Record<string, VendorProductConnectorsResponse>
> = {
  [PRIMARY_PRODUCT.id]: {
    product_id: PRIMARY_PRODUCT.id,
    connectors: [
      {
        connector: KROO_LINK,
        catalog_as_of: '2026-09-10T00:00:00.000Z',
        delivered: [
          {
            id: '00000000-0000-4000-8000-000000005510',
            name: 'Summit Model Coordination + Sage Intacct',
            mechanism_kind: null,
            mechanism_name: 'Kroo Connector',
            direction: 'a_to_b',
            source: {
              id: PRIMARY_PRODUCT.id,
              slug: PRIMARY_PRODUCT.slug,
              name: PRIMARY_PRODUCT.name,
              logo_url: null,
            },
            target: link('5520', 'sage-intacct', 'Sage Intacct'),
            via: KROO_LINK,
            created_at: '2026-09-01T00:00:00.000Z',
            updated_at: '2026-09-01T00:00:00.000Z',
            context_direction: 'outbound',
            powered_by_product: null,
            data_object_slugs: [],
            data_objects: [],
            partner_categories: [],
            partner_vendor_name: null,
            partner_vendor_slug: null,
            agreement: null,
          },
        ],
        // AECI-1092: the delivered pair can be contested from here. Kroo's vendor
        // owns it (a third-party owner), so the Summit seat is not the owner.
        delivered_contest_targets: [
          {
            id: '00000000-0000-4000-8000-000000005510',
            name: 'Summit Model Coordination + Sage Intacct',
            context_product: {
              id: PRIMARY_PRODUCT.id,
              slug: PRIMARY_PRODUCT.slug,
              name: PRIMARY_PRODUCT.name,
              logo_url: null,
            },
            other_product: link('5520', 'sage-intacct', 'Sage Intacct'),
            connector: KROO_LINK,
            contestable_fields: {
              ...EMPTY_CONTESTABLE_FIELDS,
              name: 'Summit Model Coordination + Sage Intacct',
              mechanism_name: 'Kroo Connector',
              direction: 'outbound',
              docs_url: 'https://kroo.example/docs/summit-sage',
              owner: '00000000-0000-4000-8000-000000005540',
            },
            endpoint_vendors: [
              { id: '00000000-0000-4000-8000-000000005541', name: 'Sage' },
              { id: '00000000-0000-4000-8000-000000005200', name: 'Summit BIM' },
            ],
            owner: { id: '00000000-0000-4000-8000-000000005540', name: 'Kroo' },
            is_owner: false,
            retired: false,
            sync_service_rights: null,
          },
        ],
        reachable: [
          link('5521', 'acumatica', 'Acumatica'),
          link('5522', 'netsuite', 'NetSuite'),
          link('5523', 'quickbooks-online', 'QuickBooks Online'),
        ],
      },
      {
        connector: AQUIFER_LINK,
        catalog_as_of: null,
        delivered: [],
        delivered_contest_targets: [],
        reachable: [
          link('5524', 'bluebeam-revu', 'Bluebeam Revu'),
          link('5525', 'deltek-vantagepoint', 'Deltek Vantagepoint'),
          link('5526', 'egnyte', 'Egnyte'),
          link('5527', 'microsoft-project', 'Microsoft Project'),
          link('5528', 'viewpoint-vista', 'Viewpoint Vista'),
        ],
      },
    ],
  },
};

// ─── Integration detail page (AECI-1149 to AECI-1153, §6.17) ─────────────────

const OTHER_TRIMBLE = {
  id: '00000000-0000-4000-8000-000000005304',
  slug: 'trimble-connect',
  name: 'Trimble Connect',
  logo_url: null,
};

const TRIMBLE_VENDOR = { id: '00000000-0000-4000-8000-0000000052f3', name: 'Trimble' };

/**
 * The Procore integration as the detail page reviews it: its conflict carries the
 * disagreement's raised-at date, the RFIs row is one the caller added and Procore
 * has not answered, and Procore added a Documents row the caller has not answered.
 * Kept apart from `INTEGRATION_PROCORE` because the list specs count its claims.
 */
export const INTEGRATION_PROCORE_DETAIL: VendorIntegration = {
  ...INTEGRATION_PROCORE,
  created_at: '2026-03-04T00:00:00.000Z',
  last_reviewed_at: '2026-09-10T09:00:00.000Z',
  maintained_by: 'vendor',
  counterpart_links: {
    listing_url: 'https://marketplace.procore.com/apps/summit-model-coordination',
    docs_url: null,
  },
  claims: [
    ...INTEGRATION_PROCORE.claims.map((claim): VendorClaim => {
      if (claim.agreement === 'conflict') {
        return {
          ...claim,
          created_at: '2026-06-01T00:00:00.000Z',
          disagreement: { id: claim.id, raised_at: '2026-09-12T08:00:00.000Z' },
        };
      }
      if (claim.data_object_slug === 'rfis') {
        return {
          ...claim,
          added_by: 'you',
          can_delete: true,
          created_at: '2026-08-01T10:00:00.000Z',
        };
      }
      return claim;
    }),
    {
      id: '00000000-0000-4000-8000-000000005325',
      owner_answer: null,
      integration_id: INTEGRATION_PROCORE.id,
      data_object_slug: 'documents',
      data_object_name: 'Documents',
      direction: 'inbound',
      agreement: 'single_source',
      origin: 'vendor',
      mine: [],
      counterparty: {
        asserted: true,
        note: 'Project documents now sync into Summit as of our September release.',
      },
      added_by: 'counterpart',
      can_delete: false,
      created_at: '2026-09-20T11:00:00.000Z',
      disagreement: null,
    },
  ],
};

/**
 * A live integration the caller owns and has claimed: the pencils, the received
 * change request with Accept and Decline, Settings with Retire, and the caller's
 * own links beside the other company's.
 */
export const INTEGRATION_OWNED_CLAIMED: VendorIntegration = {
  ...DETAIL_DEFAULTS,
  id: '00000000-0000-4000-8000-00000000531c',
  name: 'Summit Model Coordination and Trimble Connect',
  mechanism_kind: 'marketplace-app',
  mechanism_name: 'Trimble Connect for Summit',
  attestable: true,
  powered_by: null,
  context_product: CONTEXT_PRIMARY,
  other_product: OTHER_TRIMBLE,
  slots: ['vendor_a'],
  is_owner: true,
  owner: SUMMIT_VENDOR,
  claimed_at: '2026-09-01T00:00:00.000Z',
  retired_at: null,
  retired_by: null,
  endpoint_vendors: [SUMMIT_VENDOR, TRIMBLE_VENDOR],
  origin: 'aeci',
  created_at: '2026-01-15T00:00:00.000Z',
  maintained_by: 'vendor',
  last_reviewed_at: '2026-09-21T00:00:00.000Z',
  pricing_url: 'https://summitbim.example.com/pricing',
  own_links: {
    listing_url: 'https://summitbim.example.com/integrations/trimble-connect',
    docs_url: null,
  },
  counterpart_links: {
    listing_url: null,
    docs_url: 'https://help.trimble.example.com/connect/summit',
  },
  contestable_fields: {
    ...EMPTY_CONTESTABLE_FIELDS,
    name: 'Summit Model Coordination and Trimble Connect',
    mechanism_kind: 'marketplace-app',
    mechanism_name: 'Trimble Connect for Summit',
    direction: 'both',
    description:
      'Opens Trimble Connect projects inside Summit Model Coordination and publishes coordination issues back. Linked models load as references, so project teams see the latest coordination model without leaving the tool. Issues raised in either product keep their status in step.',
    listing_url: 'https://apps.trimble.example.com/summit',
    docs_url: null,
    pricing_model: 'Included with Summit Pro',
    maturity: 'Beta',
    owner: SUMMIT_VENDOR.id,
  },
  claims: [
    {
      id: '00000000-0000-4000-8000-000000005371',
      owner_answer: null,
      integration_id: '00000000-0000-4000-8000-00000000531c',
      data_object_slug: 'models',
      data_object_name: 'Models',
      direction: 'outbound',
      agreement: 'confirmed',
      origin: 'aeci',
      mine: [
        {
          slot: 'vendor_a',
          asserted: true,
          note: null,
          introduced_version_id: null,
          deprecated_version_id: null,
          updated_at: '2026-09-02T10:00:00.000Z',
        },
      ],
      counterparty: { asserted: true, note: null },
      added_by: null,
      can_delete: false,
      created_at: '2026-01-15T00:00:00.000Z',
      disagreement: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005372',
      owner_answer: null,
      integration_id: '00000000-0000-4000-8000-00000000531c',
      data_object_slug: 'rfis',
      data_object_name: 'RFIs',
      direction: 'both',
      agreement: 'unverified',
      origin: 'aeci',
      mine: [],
      counterparty: null,
      added_by: null,
      can_delete: false,
      created_at: '2026-01-15T00:00:00.000Z',
      disagreement: null,
    },
  ],
};

/** A change request Trimble sent the caller about the owned, claimed row. */
export const CONTEST_RECEIVED_ON_OWNED: VendorContest = {
  id: '00000000-0000-4000-8000-000000005c31',
  integration_id: INTEGRATION_OWNED_CLAIMED.id,
  anchor: 'integration',
  integration_name: INTEGRATION_OWNED_CLAIMED.name,
  context_product: CONTEXT_PRIMARY,
  other_product: OTHER_TRIMBLE,
  field: 'maturity',
  current_value: 'Beta',
  proposed_value: 'Generally available',
  current_label: null,
  proposed_label: null,
  reason: 'The Trimble Connect side left beta in March 2026. Our release notes for 2026.1 say so.',
  routed_to: 'owner',
  status: 'open',
  submitter_vendor: TRIMBLE_VENDOR,
  owner_vendor: SUMMIT_VENDOR,
  decision_note: null,
  decided_at: null,
  created_at: '2026-09-22T14:10:00.000Z',
  updated_at: '2026-09-22T14:10:00.000Z',
  protest: null,
  protest_opens_at: null,
  protest_closes_at: null,
  protest_basis: null,
  cooldown_until: null,
};

/** A closed request Trimble sent, for the owned row's history. */
export const CONTEST_RECEIVED_CLOSED_ON_OWNED: VendorContest = {
  ...CONTEST_RECEIVED_ON_OWNED,
  id: '00000000-0000-4000-8000-000000005c32',
  field: 'description',
  current_value: 'Opens Trimble Connect projects inside Summit.',
  proposed_value: 'Opens Trimble Connect projects inside Summit Model Coordination.',
  reason: 'The product name is Summit Model Coordination.',
  status: 'accepted',
  decision_note: 'Agreed, thank you.',
  decided_at: '2026-08-14T09:00:00.000Z',
  created_at: '2026-08-12T09:00:00.000Z',
  updated_at: '2026-08-14T09:00:00.000Z',
};

// ─── Product requests (AECI-1377, §4.7.6) ────────────────────────────────────

/**
 * The vendor's product requests, one per status, newest first, as
 * `GET /api/vendor/product-requests` returns them. All asked from the primary
 * product's Integrations tab. The two decided-with-a-product rows link catalogue
 * products the preview's search also knows (`autodesk-build`, `bluebeam-revu`).
 */
export const VENDOR_PRODUCT_REQUESTS_FIXTURE: readonly VendorProductRequest[] = [
  {
    id: '00000000-0000-4000-8000-0000000071a1',
    status: 'open',
    context_product_id: PRIMARY_PRODUCT.id,
    name: 'Trimble Connect',
    maker: 'Trimble',
    website: 'https://connect.trimble.com',
    body: 'We sync issues both ways with it.',
    created_at: '2026-10-14T09:00:00.000Z',
    resolved_at: null,
    decline_reason: null,
    resolved_product: null,
  },
  {
    id: '00000000-0000-4000-8000-0000000071a2',
    status: 'added',
    context_product_id: PRIMARY_PRODUCT.id,
    name: 'Autodesk Build',
    maker: 'Autodesk',
    website: null,
    body: '',
    created_at: '2026-10-10T09:00:00.000Z',
    resolved_at: '2026-10-12T09:00:00.000Z',
    decline_reason: null,
    resolved_product: {
      id: '00000000-0000-4000-8000-000000005302',
      slug: 'autodesk-build',
      name: 'Autodesk Build',
      logo_url: null,
    },
  },
  {
    id: '00000000-0000-4000-8000-0000000071a3',
    status: 'already_listed',
    context_product_id: PRIMARY_PRODUCT.id,
    name: 'Revu',
    maker: 'Bluebeam',
    website: null,
    body: '',
    created_at: '2026-10-06T09:00:00.000Z',
    resolved_at: '2026-10-07T09:00:00.000Z',
    decline_reason: null,
    resolved_product: {
      id: '00000000-0000-4000-8000-000000005305',
      slug: 'bluebeam-revu',
      name: 'Bluebeam Revu',
      logo_url: null,
    },
  },
  {
    id: '00000000-0000-4000-8000-0000000071a4',
    status: 'declined',
    context_product_id: PRIMARY_PRODUCT.id,
    name: 'Slack',
    maker: 'Salesforce',
    website: 'https://slack.com',
    body: '',
    created_at: '2026-10-02T09:00:00.000Z',
    resolved_at: '2026-10-03T09:00:00.000Z',
    decline_reason: 'We list software built for architecture, engineering and construction.',
    resolved_product: null,
  },
];

/** The portal rows the three decisions above wrote (`kind: 'product_request'`). */
export const VENDOR_PRODUCT_REQUEST_NOTIFICATIONS_FIXTURE: readonly VendorProductRequestNotification[] =
  [
    {
      kind: 'product_request',
      id: '00000000-0000-4000-8000-0000000071b2',
      event: 'added',
      request_id: '00000000-0000-4000-8000-0000000071a2',
      request_name: 'Autodesk Build',
      product: { slug: 'autodesk-build', name: 'Autodesk Build' },
      context_product: { slug: PRIMARY_PRODUCT.slug, name: PRIMARY_PRODUCT.name },
      reason: null,
      created_at: '2026-10-12T09:00:00.000Z',
    },
    {
      kind: 'product_request',
      id: '00000000-0000-4000-8000-0000000071b3',
      event: 'already_listed',
      request_id: '00000000-0000-4000-8000-0000000071a3',
      request_name: 'Revu',
      product: { slug: 'bluebeam-revu', name: 'Bluebeam Revu' },
      context_product: { slug: PRIMARY_PRODUCT.slug, name: PRIMARY_PRODUCT.name },
      reason: null,
      created_at: '2026-10-07T09:00:00.000Z',
    },
    {
      kind: 'product_request',
      id: '00000000-0000-4000-8000-0000000071b4',
      event: 'declined',
      request_id: '00000000-0000-4000-8000-0000000071a4',
      request_name: 'Slack',
      product: null,
      context_product: { slug: PRIMARY_PRODUCT.slug, name: PRIMARY_PRODUCT.name },
      reason: 'We list software built for architecture, engineering and construction.',
      created_at: '2026-10-03T09:00:00.000Z',
    },
  ];

// ─── The Billing tab (AECI-1390, E5.4) ──────────────────────────────────────

/**
 * The owner's Billing tab for {@link VENDOR_ME_FIXTURE}: one live complimentary
 * license on the primary product (flagged to release at renewal, so the badge
 * shows), one live invoice license still in the pool, and one ended invoice license
 * with its reference. Live first, as `GET /api/vendor/billing` orders them.
 */
export const VENDOR_BILLING_FIXTURE: VendorBillingResponse = {
  billing_account: {
    id: '00000000-0000-4000-8000-0000000054a0',
    billing_email: 'accounts@summitbim.example.com',
  },
  licenses: [
    {
      id: '00000000-0000-4000-8000-0000000054a1',
      source: 'complimentary',
      starts_at: '2026-09-01',
      ends_at: '2027-08-31',
      ended_at: null,
      end_reason: null,
      live: true,
      reference: null,
      assigned_product: {
        id: PRIMARY_PRODUCT.id,
        slug: PRIMARY_PRODUCT.slug,
        name: PRIMARY_PRODUCT.name,
      },
      assigned_at: '2026-09-01T10:00:00.000Z',
      release_at_renewal: true,
      cancel_at_term_end: false,
      open_release_request: null,
    },
    {
      id: '00000000-0000-4000-8000-0000000054a2',
      source: 'invoice',
      starts_at: '2026-10-01',
      ends_at: '2027-09-30',
      ended_at: null,
      end_reason: null,
      live: true,
      reference: 'PO-2026-0412',
      assigned_product: null,
      assigned_at: null,
      release_at_renewal: false,
      cancel_at_term_end: false,
      open_release_request: null,
    },
    {
      id: '00000000-0000-4000-8000-0000000054a3',
      source: 'invoice',
      starts_at: '2025-09-01',
      ends_at: '2026-08-31',
      ended_at: '2026-08-31T00:00:00.000Z',
      end_reason: 'lapsed',
      live: false,
      reference: 'INV-1043',
      assigned_product: {
        id: SECONDARY_PRODUCT.id,
        slug: SECONDARY_PRODUCT.slug,
        name: SECONDARY_PRODUCT.name,
      },
      assigned_at: '2025-09-01T10:00:00.000Z',
      release_at_renewal: false,
      cancel_at_term_end: false,
      open_release_request: null,
    },
  ],
  licenses_truncated: false,
  stripe: null,
  stripe_checkout_available: false,
  stripe_customer: false,
  legal_name: 'Summit BIM Software, Inc.',
  checkout_signer_title: 'Head of Partnerships',
  pending_grants: [],
  // AECI-1865: the one live invoice subscription in the pool.
  pool_count: 1,
  assignable_products: [
    { id: SECONDARY_PRODUCT.id, slug: SECONDARY_PRODUCT.slug, name: SECONDARY_PRODUCT.name },
  ],
};

/**
 * A complimentary grant waiting for an owner's accept (AECI-1615). Not in
 * {@link VENDOR_BILLING_FIXTURE}, so specs that do not test the waiting card stay as
 * they were. The preview dashboard and the card's specs add it.
 */
export const VENDOR_PENDING_GRANT_FIXTURE: VendorPendingGrant = {
  id: '00000000-0000-4000-8000-0000000054c1',
  kind: 'grant',
  status: 'pending_acceptance',
  quantity: 2,
  source: 'complimentary',
  starts_at: null,
  ends_at: '2027-11-30T00:00:00.000Z',
  reference: null,
  // The current version, so the card links the live page, not an archive.
  terms_version: LEGAL_AGREEMENT_CURRENT_VERSIONS.managed_plan,
  terms_version_current: true,
  items: [],
  created_at: '2026-11-09T15:00:00.000Z',
};

/** The agreements the fixture company accepted: the vendor terms at claim time. */
export const VENDOR_ACCEPTANCES_FIXTURE: readonly VendorAgreementAcceptance[] = [
  {
    id: '00000000-0000-4000-8000-0000000054b1',
    document: 'vendor_terms',
    // The current version, so the Billing tab links the live page, not an archive.
    version: LEGAL_AGREEMENT_CURRENT_VERSIONS.vendor_terms,
    source: 'claim',
    email: 'dana@summitbim.example.com',
    profile_id: '00000000-0000-4000-8000-0000000052b1',
    billing_account_id: '00000000-0000-4000-8000-0000000054a0',
    vendor_request_id: null,
    stripe_checkout_session_id: null,
    accepted_at: '2026-06-04T14:00:00.000Z',
    signer_name: 'Dana Ruiz',
    signer_title: 'Head of Partnerships',
    company_legal_name: 'Summit BIM, Inc.',
    method: null,
    license_grant_id: null,
    grant_ends_at: null,
    text_sha256: null,
    seat_role: null,
    deal_reference: null,
    deal_signed_at: null,
    // The claim form's vendor terms box (ruling 16).
    checkbox_label_sha256: AGREEMENT_CHECKBOX_LABELS.vendor_terms.sha256,
    checkbox_default_unticked: true,
    // AECI-1619: the label text, and the policy versions the claim box named.
    checkbox_label: AGREEMENT_CHECKBOX_LABELS.vendor_terms.text,
    listing_accuracy_version: LEGAL_POLICY_CURRENT_VERSIONS.listing_accuracy,
    review_guidelines_version: LEGAL_POLICY_CURRENT_VERSIONS.review_guidelines,
    plans_page_version: null,
    plans_page_sha256: null,
  },
];

/**
 * A card checkout's Managed plan acceptance (AECI-1619): the box's label, and the Plans
 * page version and snapshot hash current at checkout. Not in `VENDOR_ACCEPTANCES_FIXTURE`,
 * so the specs that count that list keep one row. The preview dashboard lists it.
 */
export const VENDOR_CHECKOUT_ACCEPTANCE_FIXTURE: VendorAgreementAcceptance = {
  ...VENDOR_ACCEPTANCES_FIXTURE[0]!,
  id: '00000000-0000-4000-8000-0000000054b2',
  document: 'managed_plan',
  version: LEGAL_AGREEMENT_CURRENT_VERSIONS.managed_plan,
  source: 'checkout',
  stripe_checkout_session_id: 'cs_test_preview_0001',
  accepted_at: '2026-11-10T16:20:00.000Z',
  checkbox_label_sha256: AGREEMENT_CHECKBOX_LABELS.managed_plan.sha256,
  checkbox_default_unticked: true,
  checkbox_label: AGREEMENT_CHECKBOX_LABELS.managed_plan.text,
  listing_accuracy_version: null,
  review_guidelines_version: null,
  plans_page_version: PLANS_PAGE_CURRENT_VERSION,
  plans_page_sha256: plansPageSha256(PLANS_PAGE_CURRENT_VERSION),
};

// ─── AECI-2045: a Sync Service product and its pairs ────────────────────────

/** The preview vendor's Sync Service product: no catalogue, so no Catalog tab. */
export const SYNC_SERVICE_PRODUCT: VendorProduct = {
  ...SECONDARY_PRODUCT,
  id: '00000000-0000-4000-8000-000000005260',
  slug: 'summit-sync',
  name: 'Summit Sync',
  is_primary: false,
  description: 'A finished sync between field and accounting products, run by Summit BIM.',
  category_slugs: [],
  trade_slugs: [],
  product_role: 'connector',
  connector_kind: 'sync_service',
  has_connector_catalog: false,
  connector_catalog_managed_by: null,
  integration_count: 0,
  review_count: 0,
  plan: FREE_PLAN,
};

/** The Free Summit vendor with the Sync Service product added (AECI-2045). */
export const VENDOR_ME_SYNC_SERVICE_FIXTURE: VendorMeResponse = withProductPlans({
  ...VENDOR_ME_FIXTURE,
  vendor: { ...VENDOR_ME_FIXTURE.vendor, verified: false },
  entitlement: FREE_PLAN,
  products: [...VENDOR_ME_FIXTURE.products, SYNC_SERVICE_PRODUCT],
});

const SYNC_LINK = {
  id: SYNC_SERVICE_PRODUCT.id,
  slug: SYNC_SERVICE_PRODUCT.slug,
  name: SYNC_SERVICE_PRODUCT.name,
  logo_url: null,
};
const OTHER_QUICKBOOKS = {
  id: '00000000-0000-4000-8000-000000005262',
  slug: 'quickbooks-online',
  name: 'QuickBooks Online',
  logo_url: null,
};
const OTHER_BUSINESS_CENTRAL = {
  id: '00000000-0000-4000-8000-000000005269',
  slug: 'business-central',
  name: 'Business Central',
  logo_url: null,
};

/** The two pairs Summit Sync delivers that Summit owns: one claimed, with flows the
 *  owner keeps, and one still unclaimed. */
export const VENDOR_SYNC_OWNED_FIXTURE: readonly OwnedIntegration[] = [
  {
    id: '00000000-0000-4000-8000-000000005263',
    anchor: 'evidenced_pair',
    name: 'Procore and Acumatica',
    mechanism_kind: null,
    mechanism_name: 'Summit Sync',
    product_a: OTHER_PROCORE,
    product_b: OTHER_ACUMATICA,
    connector: SYNC_LINK,
    connector_powered: true,
    claimed_at: '2026-11-20T00:00:00.000Z',
    retired_at: null,
    retired_by: null,
    contestable_fields: {
      ...EMPTY_CONTESTABLE_FIELDS,
      name: 'Procore and Acumatica',
      mechanism_name: 'Summit Sync',
      direction: 'both',
      description: 'Keeps commitments, change orders and invoices in step between the two.',
      listing_url: 'https://summitbim.example.com/sync/procore-acumatica',
      docs_url: 'https://summitbim.example.com/docs/sync/procore-acumatica',
      pricing_model: 'Per project, billed yearly',
      maturity: 'Generally available',
      owner: SUMMIT_VENDOR.id,
    },
    pricing_url: 'https://summitbim.example.com/sync/pricing',
    sync_service: true,
    flows_editable: true,
    flows: [
      {
        id: '00000000-0000-4000-8000-000000005264',
        data_object_slug: 'commitments',
        data_object_name: 'Commitments',
        direction: 'outbound',
        agreement: 'owner_confirmed',
        origin: 'aeci',
        answer: 'yes',
        public: true,
      },
      {
        id: '00000000-0000-4000-8000-000000005265',
        data_object_slug: 'invoices',
        data_object_name: 'Invoices',
        direction: 'inbound',
        agreement: 'unverified',
        origin: 'aeci',
        answer: null,
        public: true,
      },
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000005266',
    anchor: 'evidenced_pair',
    name: null,
    mechanism_kind: null,
    mechanism_name: null,
    product_a: OTHER_PROCORE,
    product_b: OTHER_QUICKBOOKS,
    connector: SYNC_LINK,
    connector_powered: true,
    claimed_at: null,
    retired_at: null,
    retired_by: null,
    contestable_fields: {
      ...EMPTY_CONTESTABLE_FIELDS,
      owner: SUMMIT_VENDOR.id,
    },
    pricing_url: null,
    sync_service: true,
    flows_editable: false,
    flows: [],
  },
];

/** The pairs Summit Sync delivers whose recorded owner is not Summit (AECI-2045). */
export const VENDOR_DELIVERED_PAIRS_FIXTURE: ListVendorDeliveredPairsResponse = {
  pairs: [
    {
      id: '00000000-0000-4000-8000-000000005267',
      anchor: 'evidenced_pair',
      name: null,
      product_a: OTHER_AUTODESK_BUILD,
      product_b: OTHER_ACUMATICA,
      owner: null,
      claimed: false,
      open_request_id: null,
    },
    {
      id: '00000000-0000-4000-8000-000000005268',
      anchor: 'evidenced_pair',
      name: 'Procore and Business Central',
      product_a: OTHER_PROCORE,
      product_b: OTHER_BUSINESS_CENTRAL,
      owner: { id: '00000000-0000-4000-8000-00000000526a', name: 'Ledgerline' },
      claimed: false,
      open_request_id: null,
    },
  ],
};
