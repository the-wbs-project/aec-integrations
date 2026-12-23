/**
 * Product-docs registry, the **docs manifest** (`/docs`, AECI-1104, AECI-1248;
 * `docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §3–§5, ADR 0040). It generalises the
 * `/legal/*` pattern: Markdown with scalar frontmatter in
 * `src/content/docs/<section>/<slug>.md`, inlined at build time by the esbuild
 * `text` loader, split by `parseFrontmatter` and rendered with `marked` once at
 * module init. See `src/content/README.md` for the mechanism and its traps.
 *
 * This module is the single source for the routes (`docs.routes.ts`), the docs
 * home, the section indexes, the help-center sidebar (`docs-shell.ts`), the
 * "On this page" rail, prev/next and the sitemap (`indexableDocsPaths`, loaded
 * lazily by `src/server/sitemap.ts`). The body is rendered by `renderDocsBody`
 * (`docs-markdown.ts`), which gives every `h2` and `h3` a stable id (AECI-1259).
 *
 * A section is declared in `SECTION_META` (label, summary, audience, order) and
 * gets pages by listing them in `SECTION_PAGES`. **A section with no pages does
 * not exist anywhere a visitor can see**: no home card, no route, no sitemap
 * entry. A `singlePage` section (`faq`) serves its one page at `/docs/<section>`
 * and has no index page.
 *
 * **Two guides (AECI-1265, AECI-1271).** Every section belongs to a guide, and
 * the shell's toggle switches between them. The General guide (`help`) is what
 * the `/docs` home and its sidebar show. The For vendors guide (`vendor`) is one
 * section with its own landing page (`/docs/vendors`) and its own sidebar tree.
 * Which tree renders follows from the URL alone, so a cached page is the same
 * for every visitor. The two URL spaces are disjoint: `/docs/vendors` and
 * everything under it is the vendor guide, and nothing else is. A section's URL
 * segment is its id.
 *
 * **No General page links into the vendor guide (AECI-1271).** A reader or a
 * reviewer should never land in it by accident. `buildDocsManifest` throws when
 * a General page or intro links to a vendor-guide path, unless the link is in
 * `GENERAL_TO_VENDOR_LINK_ALLOWLIST`. Links the other way are fine.
 *
 * The page order is the frontmatter `order`, not the import order, so the nav
 * and the Markdown agree on one source. `buildDocsManifest` throws at module
 * init when a page's frontmatter `section` does not match the folder, when its
 * `order` is not an integer or repeats within the section, when it does not end
 * in a `## Related` list, when a single-page section has more than one page,
 * when two pages share a path, when an intro is declared for a section with no
 * index page, or when a General page or intro links into the vendor guide.
 *
 * **Versioned pages (AECI-1619, AECI-1621).** A page listed in
 * `DOCS_PAGE_VERSIONS` (Plans and How ranking works) must carry frontmatter
 * `version` equal to its current version, and a `## Versions` section just before `## Related` that lists every known version
 * once, each linking its snapshot route (`<path>/v<version>`) and giving its
 * recorded date. A page not listed there may not carry `version`. The checks
 * mirror `checkChangeHistory` in `legal/legal-versions.ts`.
 *
 * **Pages that follow a tier's switch (AECI-2661).** This module is built once and is the
 * same on every tier, but a feature may be on in one tier and off in another. A page with
 * frontmatter `needs: my-stack`, and a passage between `docs:if my-stack` and `docs:endif`
 * comment lines (`docs-features.ts`), exist only in a manifest built with that feature on.
 * {@link docsManifestFor} returns the manifest for a set of features. Everything a visitor
 * can reach must read that one: the components through `DOCS_MANIFEST`
 * (`docs-manifest.ts`), the sitemap and the search push by passing their tier's features.
 * `DOCS_SECTIONS`, `DOCS_PAGES` and the default arguments below are the FULL manifest,
 * every feature on. They are for the route table, whose gated routes carry a `canMatch`,
 * and for specs.
 */
import signingInMd from '../../content/docs/account/signing-in.md';
import myStackMd from '../../content/docs/account/my-stack.md';
import yourDataMd from '../../content/docs/account/your-data.md';
import aboutMd from '../../content/docs/getting-started/about-aec-integrations.md';
import checkingMd from '../../content/docs/getting-started/checking-before-you-buy.md';
import extensionsModulesMd from '../../content/docs/getting-started/extensions-and-modules.md';
import readingMd from '../../content/docs/getting-started/reading-an-integration-page.md';
import taxonomyMd from '../../content/docs/getting-started/taxonomy.md';
import requestsMd from '../../content/docs/reviewers/requests-and-corrections.md';
import writingReviewMd from '../../content/docs/reviewers/writing-a-review.md';
import agreementStatesMd from '../../content/docs/trust/agreement-states.md';
import rankingMd from '../../content/docs/trust/how-ranking-works.md';
import listingSubmissionsMd from '../../content/docs/trust/listing-submissions.md';
import vendorGuideIntroMd from '../../content/docs/vendors/_index.md';
import billingMd from '../../content/docs/vendors/billing.md';
import attestingMd from '../../content/docs/vendors/confirming-integration-data.md';
import changeHistoryMd from '../../content/docs/vendors/change-history.md';
import checklistsMd from '../../content/docs/vendors/checklists.md';
import claimingMd from '../../content/docs/vendors/claiming-your-listing.md';
import connectorVendorsMd from '../../content/docs/vendors/connector-vendors.md';
import contestsMd from '../../content/docs/vendors/requesting-changes-and-appeals.md';
import dashboardMd from '../../content/docs/vendors/your-dashboard.md';
import editingMd from '../../content/docs/vendors/editing-profile-and-products.md';
import notificationsMd from '../../content/docs/vendors/notifications-and-messages.md';
import vendorOverviewMd from '../../content/docs/vendors/overview.md';
import owningMd from '../../content/docs/vendors/owning-an-integration.md';
import plansMd from '../../content/docs/vendors/plans.md';
import replyingMd from '../../content/docs/vendors/replying-to-reviews.md';
import seatMd from '../../content/docs/vendors/your-seat.md';
import { parseFrontmatter } from '../legal/legal-frontmatter';
import {
  DOCS_FEATURES,
  type DocsFeature,
  applyDocsFeatures,
  parseDocsNeeds,
} from './docs-features';
import { pathForcesNoindex } from './docs-indexing';
import { type DocsBlock, type DocsBody, type DocsHeading, renderDocsBody } from './docs-markdown';
import { DOCS_PAGE_VERSIONS, type DocsPageVersions } from './docs-page-versions';

export type { DocsBlock, DocsHeading, DocsWidget } from './docs-markdown';

/** A docs section. Its URL segment under `/docs` is its id. */
export type DocsSectionId =
  | 'getting-started'
  | 'trust'
  | 'reviewers'
  | 'account'
  | 'vendors'
  | 'faq';

/** Who a section is written for. Drives the audience split on the docs home. */
export type DocsAudience = 'reader' | 'vendor' | 'reviewer';

/**
 * Which guide a section belongs to (AECI-1265, AECI-1271). `help` is the
 * General guide: the `/docs` home and its sidebar. `vendor` is the For vendors
 * guide, which has its own landing page and sidebar tree and is listed on
 * neither. The shell's toggle switches between the two.
 */
export type DocsGuide = 'help' | 'vendor';

/** The declared chrome of one section, whether or not it has pages yet. */
export interface DocsSectionMeta {
  readonly label: string;
  /** One line, shown on the docs home and under the section `h1`. */
  readonly summary: string;
  readonly audience: DocsAudience;
  /** Position on the docs home. Unique across sections. */
  readonly order: number;
  /** The section is one page, served at `/docs/<section>` with no index page. */
  readonly singlePage?: boolean;
  /** Defaults to `help`. */
  readonly guide?: DocsGuide;
}

/** One rendered docs page. */
export interface DocsPage {
  readonly section: DocsSectionId;
  readonly slug: string;
  /**
   * Site-absolute path: `/docs/<section>/<slug>`, or `/docs/<section>` for the
   * page of a single-page section.
   */
  readonly path: string;
  readonly title: string;
  readonly description: string;
  readonly order: number;
  /** Pre-formatted display string, rendered verbatim (the legal rule). */
  readonly lastUpdated: string;
  /** The body as one HTML string, heading ids included. Specs read it; the page renders `blocks`. */
  readonly html: string;
  /** The body cut at each `h2` / `h3`, so the template can render the headings with ids. */
  readonly blocks: readonly DocsBlock[];
  /**
   * The `h2`s the "On this page" rail lists, in order. The closing `## Related`
   * is left out: the manifest guarantees it is the last `h2` of every page.
   */
  readonly headings: readonly DocsHeading[];
  /** Every link href in the body, as written. The cross-guide guard reads it. */
  readonly links: readonly string[];
  /**
   * Frontmatter `cta: managed`: the page carries the Managed call to action in
   * its rail and a sticky bar on phones (`shared/plan-cta/plan-cta.ts`). Only Plans does.
   */
  readonly cta?: 'managed';
  /** Frontmatter `version`, on a page in `DOCS_PAGE_VERSIONS` only (AECI-1619, AECI-1621). */
  readonly version?: string;
  /** Frontmatter `needs`: the page exists only where this feature is on (AECI-2661). */
  readonly needs?: DocsFeature;
}

/** A section's optional landing copy, rendered on its index page. */
export interface DocsSectionIntro {
  /** The blocks before the first heading: shown above the page list. */
  readonly lead: readonly DocsBlock[];
  /** From the first heading on: shown below the page list. */
  readonly rest: readonly DocsBlock[];
  /** The whole intro as one HTML string, heading ids included. Specs read this. */
  readonly html: string;
}

/** A section that has pages, ready to render. */
export interface DocsSection extends DocsSectionMeta {
  readonly id: DocsSectionId;
  readonly guide: DocsGuide;
  /** Where the section lives: its index page (`/docs/<id>`), or the page of a single-page section. */
  readonly path: string;
  /** True when `path` is a generated section index page. */
  readonly hasIndex: boolean;
  /** In frontmatter `order`. Never empty. */
  readonly pages: readonly DocsPage[];
  /** Landing copy for the index page, when the section declares one. */
  readonly intro?: DocsSectionIntro;
}

/** A page source as registered: the slug (file name) and the inlined Markdown. */
export interface RawDocsPage {
  readonly slug: string;
  readonly source: string;
}

/** The built manifest. */
export interface DocsManifest {
  /** Sections with at least one page, in section `order`. */
  readonly sections: readonly DocsSection[];
  /** Every page, section by section, each section in frontmatter order. */
  readonly pages: readonly DocsPage[];
}

/**
 * Section chrome. `label` and `summary` are GETTERS, so no `$localize` runs at
 * module init: `sitemap.xml` loads this module in a lazy server chunk that can
 * run before Angular has installed `$localize` in the isolate, and an eager call
 * there throws `$localize is not defined` and 500s the sitemap (AECI-1248).
 * `buildDocsManifest` keeps them lazy; keep any new chrome lazy too.
 */
const SECTION_META: Readonly<Record<DocsSectionId, DocsSectionMeta>> = {
  'getting-started': {
    get label() {
      return $localize`:@@app.docs.section.gettingStarted:Getting started`;
    },
    get summary() {
      return $localize`:@@app.docs.section.gettingStarted.summary:What AEC Integrations is, how to read an integration page, and how to check one before you buy.`;
    },
    audience: 'reader',
    order: 1,
  },
  trust: {
    get label() {
      return $localize`:@@app.docs.section.trust:Trust and ranking`;
    },
    get summary() {
      return $localize`:@@app.docs.section.trust.summary:How ranking works, how to read the agreement labels, and how we decide what to list.`;
    },
    audience: 'reader',
    order: 2,
  },
  reviewers: {
    get label() {
      return $localize`:@@app.docs.section.reviewers:Reviewer guide`;
    },
    get summary() {
      return $localize`:@@app.docs.section.reviewers.summary:Write a review, ask for a missing integration, or correct a listing.`;
    },
    audience: 'reviewer',
    order: 3,
  },
  account: {
    get label() {
      return $localize`:@@app.docs.section.account:Your account`;
    },
    get summary() {
      return $localize`:@@app.docs.section.account.summary:Signing in, and what happens to your data.`;
    },
    audience: 'reviewer',
    order: 4,
  },
  vendors: {
    get label() {
      return $localize`:@@app.docs.section.vendors:Vendor guide`;
    },
    get summary() {
      return $localize`:@@app.docs.section.vendors.summary:For vendors: claiming your listing, then the portal, editing your listings, notifications, data flows, the integrations you own, plans and your change history.`;
    },
    audience: 'vendor',
    order: 5,
    guide: 'vendor',
  },
  faq: {
    get label() {
      return $localize`:@@app.docs.section.faq:Common questions`;
    },
    get summary() {
      return $localize`:@@app.docs.section.faq.summary:Short answers to the questions people ask us most.`;
    },
    audience: 'reader',
    order: 6,
    singlePage: true,
  },
};

/** Registered pages per section. A section absent here, or empty, is hidden. */
const SECTION_PAGES: Readonly<Partial<Record<DocsSectionId, readonly RawDocsPage[]>>> = {
  'getting-started': [
    { slug: 'about-aec-integrations', source: aboutMd },
    { slug: 'reading-an-integration-page', source: readingMd },
    { slug: 'checking-before-you-buy', source: checkingMd },
    { slug: 'taxonomy', source: taxonomyMd },
    { slug: 'extensions-and-modules', source: extensionsModulesMd },
  ],
  trust: [
    { slug: 'how-ranking-works', source: rankingMd },
    { slug: 'agreement-states', source: agreementStatesMd },
    { slug: 'listing-submissions', source: listingSubmissionsMd },
  ],
  reviewers: [
    { slug: 'writing-a-review', source: writingReviewMd },
    { slug: 'requests-and-corrections', source: requestsMd },
  ],
  account: [
    { slug: 'signing-in', source: signingInMd },
    { slug: 'your-data', source: yourDataMd },
    { slug: 'my-stack', source: myStackMd },
  ],
  vendors: [
    { slug: 'overview', source: vendorOverviewMd },
    { slug: 'claiming-your-listing', source: claimingMd },
    { slug: 'your-seat', source: seatMd },
    { slug: 'your-dashboard', source: dashboardMd },
    { slug: 'editing-profile-and-products', source: editingMd },
    { slug: 'notifications-and-messages', source: notificationsMd },
    { slug: 'confirming-integration-data', source: attestingMd },
    { slug: 'owning-an-integration', source: owningMd },
    { slug: 'requesting-changes-and-appeals', source: contestsMd },
    { slug: 'replying-to-reviews', source: replyingMd },
    { slug: 'plans', source: plansMd },
    { slug: 'billing', source: billingMd },
    { slug: 'checklists', source: checklistsMd },
    { slug: 'change-history', source: changeHistoryMd },
    { slug: 'connector-vendors', source: connectorVendorsMd },
  ],
};

/**
 * Landing copy for a section index, by section (AECI-1265). Plain Markdown, no
 * frontmatter. What comes before its first heading renders above the page list;
 * the rest renders below it. Only a section with an index page may have one.
 */
const SECTION_INTROS: Readonly<Partial<Record<DocsSectionId, string>>> = {
  vendors: vendorGuideIntroMd,
};

/**
 * Versioned docs pages, keyed `<section>/<slug>`: Plans (counsel ruling 16) and
 * How ranking works (counsel Q23). The registry is `.md`-free, in
 * `docs-page-versions.ts`, so the noindex list can read it. Re-exported here.
 */
export { DOCS_PAGE_VERSIONS, type DocsPageVersions };

const VERSIONS_HEADING_TEXT = 'Versions';
const LISTED_VERSION_RE = /\bVersion (\d+\.\d+)\b/g;
const LINK_RE = /\]\(([^)\s]+)\)/g;

/**
 * The list items of the `## Versions` section, or `undefined` when the page has
 * no such section. The section runs from its heading to the next `h1` / `h2`.
 */
export function docsVersionsItems(body: string): string[] | undefined {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${VERSIONS_HEADING_TEXT}`);
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{1,2}\s/.test(line));
  return (end === -1 ? rest : rest.slice(0, end))
    .filter((line) => /^\s*[-*]\s/.test(line))
    .map((line) => line.trim());
}

/** Throws unless a versioned page's frontmatter and `## Versions` section agree with its registry entry. */
function checkDocsVersions(
  where: string,
  path: string,
  frontmatterVersion: string | undefined,
  body: string,
  h2s: readonly DocsHeading[],
  versions: DocsPageVersions | undefined,
): void {
  if (!versions) {
    if (frontmatterVersion !== undefined) {
      throw new Error(
        `Docs page "${where}" has a frontmatter version but is not in DOCS_PAGE_VERSIONS`,
      );
    }
    return;
  }
  if (frontmatterVersion !== versions.current) {
    throw new Error(
      `Docs page "${where}" frontmatter version "${frontmatterVersion}" is not the current version ${versions.current}`,
    );
  }
  if (h2s.at(-2)?.text !== VERSIONS_HEADING_TEXT) {
    throw new Error(`Docs page "${where}" needs a "## Versions" section just before "## Related"`);
  }
  const items = docsVersionsItems(body) ?? [];
  const listed = new Map<string, string>();
  for (const item of items) {
    const named = Array.from(item.matchAll(LISTED_VERSION_RE), (m) => m[1]);
    if (named.length !== 1) {
      throw new Error(
        `Docs page "${where}" versions line must name exactly one "Version X.Y": "${item}"`,
      );
    }
    const version = named[0];
    if (listed.has(version)) throw new Error(`Docs page "${where}" lists version ${version} twice`);
    if (!versions.known.includes(version)) {
      throw new Error(
        `Docs page "${where}" lists version ${version}, which is not a known version`,
      );
    }
    const archive = `${path}/v${version}`;
    const hrefs = Array.from(item.matchAll(LINK_RE), (m) => m[1]);
    if (!hrefs.includes(archive)) {
      throw new Error(
        `Docs page "${where}" versions line for ${version} does not link to ${archive}`,
      );
    }
    for (const href of hrefs) {
      if (href.startsWith(`${path}/`) && href !== archive) {
        throw new Error(
          `Docs page "${where}" versions line links to ${href}, which does not resolve`,
        );
      }
    }
    const recorded = versions.recordedOn[version];
    if (!recorded || !item.includes(recorded)) {
      throw new Error(
        `Docs page "${where}" versions line for ${version} does not give its recorded date "${recorded ?? '(none in the registry)'}"`,
      );
    }
    listed.set(version, item);
  }
  for (const version of versions.known) {
    if (!listed.has(version))
      throw new Error(`Docs page "${where}" does not list version ${version}`);
  }
}

/**
 * Rendered bodies by their Markdown. The manifests of two feature sets share almost every
 * page, so the second one parses only the bodies that differ.
 */
const renderedBodies = new Map<string, DocsBody>();

function renderBody(body: string): DocsBody {
  let rendered = renderedBodies.get(body);
  if (!rendered) {
    rendered = renderDocsBody(body);
    renderedBodies.set(body, rendered);
  }
  return rendered;
}

/** The page, or `undefined` when it needs a feature that is not in `features`. */
function buildPage(
  section: DocsSectionId,
  meta: DocsSectionMeta,
  { slug, source }: RawDocsPage,
  pageVersions: Readonly<Record<string, DocsPageVersions>>,
  features: readonly DocsFeature[],
): DocsPage | undefined {
  const { data, body: raw } = parseFrontmatter(source);
  const where = `${section}/${slug}`;
  const needs = parseDocsNeeds(data['needs'], where);
  if (needs !== undefined && !features.includes(needs)) return undefined;
  const body = applyDocsFeatures(raw, features, where);
  if (data['section'] !== section) {
    throw new Error(`Docs page "${slug}" declares section "${data['section']}", not "${section}"`);
  }
  const order = Number(data['order'] ?? Number.NaN);
  if (!Number.isInteger(order)) {
    throw new Error(`Docs page "${section}/${slug}" has no integer frontmatter order`);
  }
  const cta = data['cta'];
  if (cta !== undefined && cta !== 'managed') {
    throw new Error(`Docs page "${section}/${slug}" has an unknown frontmatter cta "${cta}"`);
  }
  const { html, blocks, h2s, links } = renderBody(body);
  if (h2s.at(-1)?.text !== 'Related') {
    throw new Error(`Docs page "${section}/${slug}" does not end in a "## Related" list`);
  }
  const path = meta.singlePage ? `/docs/${section}` : `/docs/${section}/${slug}`;
  checkDocsVersions(
    `${section}/${slug}`,
    path,
    data['version'],
    body,
    h2s,
    pageVersions[`${section}/${slug}`],
  );
  return {
    section,
    slug,
    path,
    ...(data['version'] === undefined ? {} : { version: data['version'] }),
    ...(needs === undefined ? {} : { needs }),
    title: data['title'] ?? '',
    description: data['description'] ?? '',
    order,
    lastUpdated: data['last_updated'] ?? '',
    ...(cta === 'managed' ? { cta } : {}),
    html,
    blocks,
    headings: h2s.slice(0, -1),
    links,
  };
}

/** Cuts an intro at its first heading: the lead goes above the page list. */
function buildIntro(source: string): DocsSectionIntro & { readonly links: readonly string[] } {
  const { blocks, html, links } = renderDocsBody(source);
  const split = blocks.findIndex((block) => block.heading !== undefined);
  return split < 0
    ? { lead: blocks, rest: [], html, links }
    : { lead: blocks.slice(0, split), rest: blocks.slice(split), html, links };
}

/**
 * General → vendor-guide links that are allowed on purpose (AECI-1271). Empty,
 * and meant to stay that way: a reader or reviewer should not land in the vendor
 * guide by accident. Adding an entry is a deliberate choice, made in review.
 * An entry is a path (`/docs/vendors/plans`), matched with any fragment or
 * query on the link removed.
 */
export const GENERAL_TO_VENDOR_LINK_ALLOWLIST: readonly string[] = [];

/** The site's own origins. A link to one is checked by its path. */
const OWN_ORIGIN = 'https://www.aecintegrations.com';

/**
 * The path a docs link points at, fragment and query removed, or `undefined`
 * for a link off the site (`mailto:`, another host). Plain `URL`, no DOM: this
 * runs at module init on the server.
 */
function sitePath(href: string): string | undefined {
  let url: URL;
  try {
    url = new URL(href, OWN_ORIGIN);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (url.hostname !== 'aecintegrations.com' && !url.hostname.endsWith('.aecintegrations.com')) {
    return undefined;
  }
  return url.pathname.replace(/\/+$/, '') || '/';
}

/**
 * Throws when a General page or intro links into the vendor guide and the link
 * is not allowlisted. A link lands in the vendor guide when its path is a
 * vendor-guide section or page path, or sits under one.
 */
function assertNoGeneralToVendorLinks(
  sections: readonly DocsSection[],
  introLinks: ReadonlyMap<DocsSectionId, readonly string[]>,
  allowlist: readonly string[],
): void {
  const vendorPaths = sections
    .filter((section) => section.guide === 'vendor')
    .flatMap((section) => [section.path, ...section.pages.map((page) => page.path)]);
  const intoVendorGuide = (path: string): boolean =>
    vendorPaths.some((vendor) => path === vendor || path.startsWith(`${vendor}/`));
  for (const section of sections) {
    if (section.guide !== 'help') continue;
    const sources: { readonly file: string; readonly links: readonly string[] }[] = [
      { file: `content/docs/${section.id}/_index.md`, links: introLinks.get(section.id) ?? [] },
      ...section.pages.map((page) => ({
        file: `content/docs/${section.id}/${page.slug}.md`,
        links: page.links,
      })),
    ];
    for (const { file, links } of sources) {
      for (const href of links) {
        const path = sitePath(href);
        if (path === undefined || !intoVendorGuide(path) || allowlist.includes(path)) continue;
        throw new Error(
          `docs: ${file} links into the vendor guide (${href}). Add it to GENERAL_TO_VENDOR_LINK_ALLOWLIST if that is deliberate.`,
        );
      }
    }
  }
}

/**
 * Builds the manifest from declared section chrome and registered pages. Pure,
 * and exported so a spec can build a fixture manifest (an empty section, a
 * single-page section) without touching the real content.
 */
export function buildDocsManifest(
  meta: Readonly<Record<DocsSectionId, DocsSectionMeta>>,
  pagesBySection: Readonly<Partial<Record<DocsSectionId, readonly RawDocsPage[]>>>,
  introsBySection: Readonly<Partial<Record<DocsSectionId, string>>> = {},
  crossGuideAllowlist: readonly string[] = GENERAL_TO_VENDOR_LINK_ALLOWLIST,
  // Empty by default, so a fixture manifest may reuse a real slug such as `plans`.
  // The real manifest passes `DOCS_PAGE_VERSIONS`.
  pageVersions: Readonly<Record<string, DocsPageVersions>> = {},
  features: readonly DocsFeature[] = DOCS_FEATURES,
): DocsManifest {
  const sections: DocsSection[] = [];
  const introLinks = new Map<DocsSectionId, readonly string[]>();
  const pathOwners = new Map<string, string>();
  for (const id of Object.keys(meta) as DocsSectionId[]) {
    const raw = pagesBySection[id] ?? [];
    if (raw.length === 0) continue;
    const sectionMeta = meta[id];
    if (sectionMeta.singlePage && raw.length > 1) {
      throw new Error(`Docs section "${id}" is single-page but registers ${raw.length} pages`);
    }
    const pages = raw.flatMap(
      (page) => buildPage(id, sectionMeta, page, pageVersions, features) ?? [],
    );
    // The section's index route has no `canMatch`, so it must exist on every tier.
    if (pages.every((page) => page.needs !== undefined)) {
      throw new Error(`Docs section "${id}" has no page that exists with every feature off`);
    }
    const seen = new Map<number, string>();
    for (const page of pages) {
      const clash = seen.get(page.order);
      if (clash) {
        throw new Error(
          `Docs pages "${id}/${clash}" and "${id}/${page.slug}" share order ${page.order}`,
        );
      }
      seen.set(page.order, page.slug);
      const owner = pathOwners.get(page.path);
      if (owner) throw new Error(`Docs pages "${owner}" and "${id}/${page.slug}" share a path`);
      pathOwners.set(page.path, `${id}/${page.slug}`);
    }
    pages.sort((a, b) => a.order - b.order);

    const hasIndex = !sectionMeta.singlePage;
    // A section's path is `/docs/<id>`, and ids are unique, so no two sections
    // can own one index path now that the `urlSegment` override is gone.
    const path = `/docs/${id}`;
    const introSource = introsBySection[id];
    if (introSource !== undefined && !hasIndex) {
      throw new Error(`Docs section "${id}" has an intro but no index page to show it on`);
    }
    const intro = introSource === undefined ? undefined : buildIntro(introSource);
    if (intro) introLinks.set(id, intro.links);

    // No spread: it would read the `label` / `summary` getters, and so call
    // `$localize`, at module init (see `SECTION_META`).
    sections.push({
      id,
      path,
      hasIndex,
      pages,
      audience: sectionMeta.audience,
      order: sectionMeta.order,
      singlePage: sectionMeta.singlePage === true,
      guide: sectionMeta.guide ?? 'help',
      intro: intro && { lead: intro.lead, rest: intro.rest, html: intro.html },
      get label() {
        return sectionMeta.label;
      },
      get summary() {
        return sectionMeta.summary;
      },
    });
  }
  sections.sort((a, b) => a.order - b.order);
  assertNoGeneralToVendorLinks(sections, introLinks, crossGuideAllowlist);
  return { sections, pages: sections.flatMap((section) => section.pages) };
}

const manifests = new Map<string, DocsManifest>();

/**
 * The real manifest with exactly these features on (AECI-2661). Built once per set. A page
 * or passage that needs a feature outside the set is not in it anywhere.
 */
export function docsManifestFor(features: readonly DocsFeature[]): DocsManifest {
  const on = DOCS_FEATURES.filter((feature) => features.includes(feature));
  const key = on.join(',');
  let manifest = manifests.get(key);
  if (!manifest) {
    manifest = buildDocsManifest(
      SECTION_META,
      SECTION_PAGES,
      SECTION_INTROS,
      GENERAL_TO_VENDOR_LINK_ALLOWLIST,
      DOCS_PAGE_VERSIONS,
      on,
    );
    manifests.set(key, manifest);
  }
  return manifest;
}

/** Every feature on. Not what a tier shows: see {@link docsManifestFor}. */
const MANIFEST = docsManifestFor(DOCS_FEATURES);

/** Sections with at least one page, in section order. Empty sections never appear. */
export const DOCS_SECTIONS: readonly DocsSection[] = MANIFEST.sections;

/** Every docs page, section by section, each section in frontmatter order. */
export const DOCS_PAGES: readonly DocsPage[] = MANIFEST.pages;

/** A non-empty section, or `undefined`. */
export function getDocsSection(
  section: string,
  manifest: DocsManifest = MANIFEST,
): DocsSection | undefined {
  return manifest.sections.find((entry) => entry.id === section);
}

/** The pages of one section, in frontmatter order. */
export function docsSection(section: DocsSectionId): readonly DocsPage[] {
  return getDocsSection(section)?.pages ?? [];
}

/** The page with this section id and slug, or `undefined`. */
export function getDocsPage(
  section: string,
  slug: string,
  manifest: DocsManifest = MANIFEST,
): DocsPage | undefined {
  return manifest.pages.find((page) => page.section === section && page.slug === slug);
}

/** The page served at this path, or `undefined`. */
export function getDocsPageByPath(
  path: string,
  manifest: DocsManifest = MANIFEST,
): DocsPage | undefined {
  return manifest.pages.find((page) => page.path === path);
}

/** The section whose index page is served at this path, or `undefined`. */
export function getDocsSectionIndexByPath(
  path: string,
  manifest: DocsManifest = MANIFEST,
): DocsSection | undefined {
  return manifest.sections.find((section) => section.hasIndex && section.path === path);
}

/** The sections of one guide, in section order. */
export function docsSectionsInGuide(
  guide: DocsGuide,
  manifest: DocsManifest = MANIFEST,
): readonly DocsSection[] {
  return manifest.sections.filter((section) => section.guide === guide);
}

/**
 * The guide a docs path belongs to: its page's section, or its index page's
 * section. The home and anything unknown are the help center.
 */
export function docsGuideForPath(path: string, manifest: DocsManifest = MANIFEST): DocsGuide {
  const page = getDocsPageByPath(path, manifest);
  const section = page
    ? manifest.sections.find((entry) => entry.id === page.section)
    : getDocsSectionIndexByPath(path, manifest);
  return section?.guide ?? 'help';
}

/** The previous and next page in the same section, by `order`. Never across sections. */
export function docsNeighbours(
  page: DocsPage,
  manifest: DocsManifest = MANIFEST,
): { readonly prev?: DocsPage; readonly next?: DocsPage } {
  const pages = getDocsSection(page.section, manifest)?.pages ?? [];
  const index = pages.findIndex((entry) => entry.slug === page.slug);
  if (index < 0) return {};
  return { prev: pages[index - 1], next: pages[index + 1] };
}

/**
 * The docs paths `sitemap.xml` lists: `/docs`, each section index, each page,
 * minus anything `pathForcesNoindex` covers. A single-page section contributes
 * its one path once. The manifest is required: the caller names its tier's features.
 */
export function indexableDocsPaths(manifest: DocsManifest): readonly string[] {
  const paths = ['/docs'];
  for (const section of manifest.sections) {
    if (section.hasIndex) paths.push(section.path);
    for (const page of section.pages) paths.push(page.path);
  }
  return paths.filter((path) => !pathForcesNoindex(path));
}
