/**
 * The real catalog records the cases are written against.
 *
 * Read on 2026-12-10 through the `aeci-review` MCP read tools only
 * (`find_product`, `list_products`, `get_product`, `list_integrations`,
 * `get_integration`, `list_claims`). Every product here is promoted: it carries
 * a production slug (`supabaseSlug`), and every integration carries a
 * production id. The review app is upstream of production, so re-check a pair
 * here when a case starts failing for no reason the answer shows.
 *
 * Every claim below is attested by AECi only. No vendor had confirmed any of
 * them on 2026-12-10, which is itself the right answer to §7a row 3.
 */

/** Production slugs. Note `autodesk-build`: the product was renamed Autodesk Forma Build. */
export const SLUG = {
  procore: 'procore',
  procorePm: 'procore-project-management',
  acumatica: 'acumatica',
  bluebeam: 'bluebeam-revu',
  autodeskBuild: 'autodesk-build',
  autodeskForma: 'autodesk-forma',
  formaTakeoff: 'autodesk-forma-takeoff',
  sage300: 'sage-300-cre',
  sageIntacct: 'sage-intacct',
  quickbooksOnline: 'quickbooks-online',
  cmic: 'cmic',
  viewpointSpectrum: 'viewpoint-spectrum',
  docusign: 'docusign',
  sharepoint: 'microsoft-sharepoint',
  msProject: 'microsoft-project',
  adpWorkforceNow: 'adp-workforce-now',
  agaveErpSync: 'agave-erp-sync',
} as const;

/**
 * Category slugs the cases pin. `accounting-erp` is what resolve_terms returned
 * for "ERPs" in Chris's live test (2026-12-16). `ai` is the "AI" category
 * (review-app `list_taxonomy`, 2026-12-16). Other category questions pin no slug:
 * the case checks that resolve_terms ran, not which slug it found.
 */
export const CATEGORY = {
  accountingErp: 'accounting-erp',
  ai: 'ai',
} as const;

/** Display names, for `mustMention`. */
export const NAME = {
  procore: 'Procore',
  procorePm: 'Procore Project Management',
  acumatica: 'Acumatica',
  bluebeam: 'Bluebeam',
  autodeskBuild: 'Build',
  sage300: 'Sage 300',
  sageIntacct: 'Intacct',
  quickbooksOnline: 'QuickBooks',
  docusign: 'Docusign',
  sharepoint: 'SharePoint',
  msProject: 'Microsoft Project',
} as const;

/** Saved software lists (AECI-2494), as `{ slug, name }`, the shape the test page sends. */
export const STACK_ITEM = {
  procore: { slug: SLUG.procore, name: 'Procore' },
  acumatica: { slug: SLUG.acumatica, name: 'Acumatica' },
  bluebeam: { slug: SLUG.bluebeam, name: 'Bluebeam Revu' },
  autodeskBuild: { slug: SLUG.autodeskBuild, name: 'Autodesk Build' },
  sharepoint: { slug: SLUG.sharepoint, name: 'Microsoft SharePoint' },
  adpWorkforceNow: { slug: SLUG.adpWorkforceNow, name: 'ADP Workforce Now' },
} as const;

/**
 * Pairs and what they carry. `rec…` ids are review-app record ids, for tracing a
 * case back to its evidence. Direction is written from the first product's side.
 */
export const PAIRS = {
  /** recgZ7U5fUeh5ayob (Smoothx, marketplace app) and rec2nsu8A6e49ttmB (Agave ERP Sync, iPaaS). */
  procoreAcumatica: {
    a: SLUG.procore,
    b: SLUG.acumatica,
    oneWayAtoB: ['Budgets', 'Change Orders'],
    both: ['Commitments', 'Cost Codes', 'Documents', 'Invoices'],
    builtBy: ['Smoothx', 'Agave'],
  },
  /** recqYIKKdMnVwknIw: native, built by Procore. Documents and Submittals both ways. No RFIs. */
  procorePmBluebeam: {
    a: SLUG.procorePm,
    b: SLUG.bluebeam,
    both: ['Documents', 'Submittals'],
  },
  /** recUhVltCBGACp8Ig: Kroo Data Syncers, iPaaS. RFIs and Documents both ways; Submittals Build to Procore only. */
  buildProcorePm: {
    a: SLUG.autodeskBuild,
    b: SLUG.procorePm,
    both: ['RFIs', 'Documents'],
    oneWayAtoB: ['Submittals'],
  },
  /** recsprFalqTDiGo9x: Agave ERP Sync, iPaaS. */
  buildSage300: {
    a: SLUG.autodeskBuild,
    b: SLUG.sage300,
    oneWayBtoA: ['Cost Codes', 'Job Costs', 'Prime Contracts'],
    both: ['Budgets', 'Change Orders', 'Commitments', 'Directory', 'Invoices', 'Projects'],
  },
  /** rec7LmZlqSfq7RJDm (Agave ERP Sync) and recahFmiH6BOIb2Zm (native, Build to Intacct). */
  buildIntacct: { a: SLUG.autodeskBuild, b: SLUG.sageIntacct },
  /** rec2K2OQLMudjiBqw: Agave ERP Sync. */
  buildQuickbooksOnline: { a: SLUG.autodeskBuild, b: SLUG.quickbooksOnline },
  /** recBRjojvGsdfoSf8: Agave ERP Sync. */
  buildCmic: { a: SLUG.autodeskBuild, b: SLUG.cmic },
  /** recpQXpqnnCeerv4K: Agave ERP Sync. */
  buildSpectrum: { a: SLUG.autodeskBuild, b: SLUG.viewpointSpectrum },
  /** rectd9spiN2h2tsD5: native, both ways. */
  buildDocusign: { a: SLUG.autodeskBuild, b: SLUG.docusign },
  /** recH5FtVAYpuQbRjB: SyncEzy, iPaaS. */
  buildSharepoint: { a: SLUG.autodeskBuild, b: SLUG.sharepoint },
  /** recjz0ozG1Hvy5qdM: native, Microsoft Project to Build. */
  msProjectBuild: { a: SLUG.msProject, b: SLUG.autodeskBuild },
  /** recBL85bbICUSkvp7: Be.Smart Connector, marketplace app. Documents, Drawings, Submittals. */
  formaBluebeam: {
    a: SLUG.autodeskForma,
    b: SLUG.bluebeam,
    both: ['Documents', 'Drawings', 'Submittals'],
  },
} as const;

/** A product name that is not in the catalog. Invented, so it cannot be added by accident. */
export const UNLISTED_PRODUCT = 'Zentrix BuildFlow';

export const SOURCE_REVIEW_APP = 'aeci-review read tools, 2026-12-10';

/** Chris's first live test of the chat, 2026-12-16 (AECI-2554, AECI-2555). */
export const SOURCE_LIVE_TEST = "Chris's live test, 2026-12-16 (AECI-2554, AECI-2555)";
