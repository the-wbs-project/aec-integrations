/**
 * Angular-free helpers backing `MetaService`. Kept in a separate module so the
 * Vitest spec can import them under plain Node without dragging Angular's
 * partial-compiled platform packages into the test process.
 *
 * Spec anchor: docs/STAGE_1_PHASE_2_SPEC.md §9 (§9.1 metadata, §9.2 JSON-LD).
 */

import { compareText } from '@aeci/shared/text-sort';
import type { ClaimStatus, ProductDetail, ProductListItem, VendorDetail } from '@aeci/shared';

export const META_DESCRIPTION_MAX = 155;

/**
 * The publisher / brand name used in the home structured data (§20.3 `WebSite`
 * and the publisher `Organization`). The `· AEC Integrations` title chrome is
 * `$localize`-wrapped in `MetaService`, but this is the language-neutral brand
 * proper-noun that schema.org consumes, so it stays a plain constant.
 */
export const SITE_NAME = 'AEC Integrations';

/**
 * Other names the site goes by, emitted as `WebSite.alternateName`. Google's
 * site-name system falls back to these when it judges `SITE_NAME` too generic,
 * before falling back to the bare domain.
 */
export const SITE_ALTERNATE_NAMES: readonly string[] = ['AECi'];

/**
 * The fallback share card (AECI-783): a rendered 1200×630 PNG for every page with
 * no card or shareable logo of its own. It names no entity, so it reads correctly
 * beside any product, vendor, pair, taxonomy or static page. Source + generator:
 * `apps/web/scripts/default-og-template.html` (regenerate with
 * `pnpm --filter @aeci/web og:default`).
 *
 * It replaced `/branding/monogram-light.svg`, which no scraper rendered: it was an
 * SVG, and it went out as a relative path. Every share image now goes through
 * {@link resolveOgImage}, which makes it absolute and refuses SVG.
 *
 * The home `Organization` JSON-LD `logo` uses `SITE_LOGO`, and the home share
 * preview uses `HOME_OG_IMAGE`. Per-entity OG cards are a separate effort.
 */
export const DEFAULT_OG_IMAGE = '/branding/default-og.png';

/**
 * The home `Organization` JSON-LD `logo`: the square stacked logo ("AEC", the
 * clay connector, "Integrations"), a 512×512 PNG. It is the same mark as the
 * Google OAuth consent-screen logo, so a crawler matching that logo to the site
 * finds it here. Construction: `branding/logo-construction.md` §The stacked logo.
 */
export const SITE_LOGO = '/branding/stacked-logo-512.png';

/**
 * The dedicated home share card (AECI-276): a real, rendered 1200×630 PNG, not
 * the fallback monogram, so a shared `/` link previews as a marketing card
 * rather than a bare logo. Source + generator: `apps/web/scripts/home-og-*`
 * (regenerate with `pnpm --filter @aeci/web og:home`). `setHomeMeta` emits it
 * through {@link resolveOgImage}, as every page does.
 */
export const HOME_OG_IMAGE = '/branding/home-og.png';

/**
 * The `/vendor-program` share card (AECI-1283): a 1200×630 PNG built for LinkedIn,
 * where the vendor page is shared most. Same generator as the home card, with its
 * own template (`apps/web/scripts/vendor-program-og-template.html`); regenerate
 * with `pnpm --filter @aeci/web og:vendor-program`. The page passes it to
 * `setStaticPageMeta` as `ogImage`, which emits it as an absolute URL.
 */
export const VENDOR_PROGRAM_OG_IMAGE = '/branding/vendor-program-og.png';

/**
 * The subject logo a share card or JSON-LD may carry (AECI-1618, ADR 0051). An
 * unclaimed listing keeps a small logo on the page itself, with the "not affiliated"
 * wording beside it. A share card, a search result and structured data show no such
 * wording, so they carry no logo: the caller falls back to `DEFAULT_OG_IMAGE` and the
 * JSON-LD omits the field. Ruled by Chris, 2026-11-06. Only `'claimed'` carries the
 * logo: a missing `claim_status` (a response from an API that predates the field)
 * carries none, so the rule fails closed (AECI-1851).
 */
export function shareableLogo(subject: {
  logo_url: string | null;
  claim_status: ClaimStatus;
}): string | undefined {
  if (subject.claim_status !== 'claimed') return undefined;
  return subject.logo_url ?? undefined;
}

/**
 * The `og:image` / `twitter:image` value for a page (AECI-783). Scrapers need an
 * absolute URL and reject SVG, so either fault previews with no image at all.
 *
 * - No image: the default card, `DEFAULT_OG_IMAGE`.
 * - A root-relative path is resolved against `origin`, the serving origin of the
 *   page's canonical (ADR 0011). Uploaded logos are stored this way
 *   (`/api/logos/<sha256>`), so they need it as much as the site's own cards do.
 * - A protocol-relative `//host/…` URL is pinned to `https:`.
 * - Anything that is not `http(s)`, or whose path ends in `.svg`, falls back to the
 *   default card. A curated `logo_url` can be an SVG.
 *
 * `origin` has no trailing slash, as `originOf` returns it.
 */
export function resolveOgImage(image: string | undefined, origin: string): string {
  const fallback = `${origin}${DEFAULT_OG_IMAGE}`;
  if (!image) return fallback;

  let absolute: string;
  if (image.startsWith('//')) absolute = `https:${image}`;
  else if (image.startsWith('/')) absolute = `${origin}${image}`;
  else absolute = image;

  let parsed: URL;
  try {
    parsed = new URL(absolute);
  } catch {
    return fallback;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fallback;
  if (parsed.pathname.toLowerCase().endsWith('.svg')) return fallback;
  return absolute;
}

/** Lightweight meta-tag shape; structurally compatible with Angular's `MetaDefinition`. */
export type MetaTag = { name: string; content: string } | { property: string; content: string };

export interface OgTagInput {
  title: string;
  description: string;
  url: string;
  type: string;
  image: string;
  /** The active `LOCALE_ID` (BCP-47, e.g. `en-US`); emitted as `og:locale`. */
  locale: string;
}

export interface SoftwareApplicationLd {
  '@context': 'https://schema.org';
  '@type': 'SoftwareApplication';
  '@id'?: string;
  name: string;
  description?: string;
  url?: string;
  applicationCategory?: string;
  applicationSubCategory?: string;
}

/**
 * A product node NESTED inside another payload's `about` (the pair page, §9.2a).
 * Carries no `@context` — a nested node inherits the enclosing document's — and
 * its `@id` is the same URI the product detail page publishes on its own
 * `SoftwareApplicationLd`, which is what turns three isolated JSON-LD islands
 * into one entity graph.
 */
export interface AboutSoftwareApplicationLd {
  '@type': 'SoftwareApplication';
  '@id': string;
  name: string;
  url: string;
  image?: string;
  publisher?: { '@type': 'Organization'; name: string };
}

export interface OrganizationLd {
  '@context': 'https://schema.org';
  '@type': 'Organization';
  name: string;
  url?: string;
  logo?: string;
  foundingDate?: string;
  address?: string;
}

/**
 * `schema.org/SearchAction` nested in the home `WebSite` payload — the signal
 * Google reads to offer a sitelinks search box (§20.3). `target` is a URI
 * template; `query-input` names the substitution variable.
 */
export interface SearchActionLd {
  '@type': 'SearchAction';
  target: string;
  'query-input': string;
}

/**
 * `schema.org/WebSite` JSON-LD for the home page (§20.3). Carries the site name
 * and its alternate names (the input to Google's site-name display), the
 * homepage URL, and a `SearchAction` `potentialAction` so search engines can
 * render the sitelinks search box wired to `/search`.
 */
export interface WebSiteLd {
  '@context': 'https://schema.org';
  '@type': 'WebSite';
  name: string;
  alternateName: string[];
  url: string;
  potentialAction: SearchActionLd;
}

/**
 * Truncate `input` to ≤ `max` characters at a word boundary, appending an
 * ellipsis. Returns `''` for null / empty / whitespace-only input. If a single
 * token exceeds `max`, hard-cut at `max - 1` and append '…'.
 */
export function truncateAtWordBoundary(
  input: string | null | undefined,
  max: number = META_DESCRIPTION_MAX,
): string {
  if (!input) return '';
  const collapsed = input.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return '';
  if (collapsed.length <= max) return collapsed;

  const slice = collapsed.slice(0, max - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > 0 ? slice.slice(0, lastSpace) : slice;
  return `${cut}…`;
}

/** Strip query string and fragment from a URL. Returns input unchanged if it doesn't parse. */
export function stripQueryParams(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * The ONLY query params allowed to survive into a `<link rel="canonical">` (AECI-803).
 *
 * `page` is here because the paginated listings (`/products` and the four taxonomy
 * browse routes) publish a real, crawlable `?page=N+1` trail from
 * `<aec-pagination-footer>`, and Google's guidance for those is a SELF-referential
 * canonical per page. Everything else stays stripped, `sort` and the facet ids
 * included: their controls are a `<select>` and buttons, so no `href` leads to those
 * URLs, they are not in the index, and they must not become canonical targets.
 *
 * Adding to this set is a cache-correctness decision, not just an SEO one. The
 * canonical is baked into the edge-cached HTML, so an allowed param MUST also be in
 * `LISTING_CACHE_KEY_PARAMS` (`apps/web/src/app/core/listing-cache-key-params.ts`) — otherwise two URLs
 * that differ only in that param share one cache entry and the first render's
 * canonical is served to both. `utm_*` is the live example of why: it is deliberately
 * absent from both lists.
 *
 * Governing docs: `docs/STAGE_1_PHASE_2_SPEC.md` §9.1a, `docs/STAGE_1_SPEC.md` §20.6,
 * `docs/CACHE_STRATEGY.md` §4a.
 */
export const CANONICAL_QUERY_ALLOWLIST: ReadonlySet<string> = new Set(['page']);

/**
 * Strip the fragment and every query param EXCEPT those named in `keep`.
 *
 * Same failure contract as `stripQueryParams`: a value that doesn't parse as an
 * absolute URL is returned unchanged. Param order is normalized to the allowlist's
 * iteration order rather than the input's, so two orderings of the same allowed set
 * produce one canonical string.
 */
export function stripQueryParamsExcept(url: string, keep: ReadonlySet<string>): string {
  try {
    const parsed = new URL(url);
    const kept = new URLSearchParams();
    for (const name of keep) {
      for (const value of parsed.searchParams.getAll(name)) kept.append(name, value);
    }
    parsed.search = kept.toString();
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * The scheme+host origin of an absolute URL (no trailing slash, no path), e.g.
 * `https://aecintegrations.com/` → `https://aecintegrations.com`. Used to build
 * the home `WebSite` / `Organization` JSON-LD against the serving origin
 * (canonical URLs are self-referential, ADR 0011). Returns the input unchanged
 * if it doesn't parse.
 */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * The `<title>` budget: no rendered title may be longer than this many
 * characters (Phase 2 Spec §9.1, AECI-1055). Google truncates a result title by
 * pixel width, around 60 characters, and the part it cuts is the end, which on a
 * product-PAIR title is the second product name: the half that matches the
 * query. Bing Webmaster Tools' "Title too long" rule (70 or more) is met as a
 * side effect.
 */
export const TITLE_MAX_LENGTH = 60;

/**
 * Fit a page title into `max` characters with a degradation ladder. First fit
 * wins:
 *
 * 1. `{name}{suffix}`, the full title with the brand chrome;
 * 2. `name` alone, the brand suffix dropped;
 * 3. each of `shorter`, in order: shorter wordings of `name` the caller
 *    composed (`"{c} + {o} integration"`, then `"{c} + {o}"` on a pair);
 * 4. when nothing fits, the last rung, emitted whole.
 *
 * Nothing is ever cut. A rung is a whole phrase the caller wrote, so a product
 * name never loses a word. The page-specific words are the part that ranks;
 * the brand is already carried by `og:site_name` and the result's URL, which is
 * why it is the first thing to go.
 */
export function fitTitle(
  name: string,
  suffix: string,
  shorter: readonly string[] = [],
  max: number = TITLE_MAX_LENGTH,
): string {
  const rungs = [`${name}${suffix}`, name, ...shorter];
  return rungs.find((rung) => rung.length <= max) ?? shorter.at(-1) ?? name;
}

/**
 * Most partner names a composed entity description will name (Phase 2 Spec
 * §9.1). Three is what fits the 155-char budget alongside a count and the trust
 * line on a typical product; `composeEntityDescription` shrinks below it when a
 * long name would overflow.
 */
export const META_DESCRIPTION_MAX_NAMES = 3;

/**
 * The distinct catalog products this product has an integration with, by name,
 * sorted case-insensitively.
 *
 * Both endpoints of every row are considered and the page product is dropped,
 * rather than assuming `integrations_as_source` always carries the partner as
 * `target`. Connector-evidenced pairs are mapped into these arrays by endpoint
 * (`a`/`b`), not by direction, so the endpoint-position assumption does not hold
 * for every row. `via` is deliberately NOT included: the connector delivering an
 * edge is not a tool the product integrates WITH.
 *
 * The API returns these relations unordered (`productDetailConfig` applies no
 * `orderBy`), so the sort is what makes a rendered description deterministic
 * across requests — which matters because this string lands in a URL-keyed edge
 * cache entry. `compareText` (`@aeci/shared/text-sort`, AECI-825) is what makes
 * that hold: it pins the collation to `'en'`, and the slug breaks a case-only tie. An unpinned
 * `localeCompare` would resolve against the ambient locale, and `applyMeta` runs
 * under the SSR Worker AND again in the browser on every client navigation.
 */
export function integrationPartnerNames(product: ProductDetail): string[] {
  const bySlug = new Map<string, string>();
  const add = (link: { slug: string; name: string }): void => {
    if (link.slug === product.slug) return;
    if (!bySlug.has(link.slug)) bySlug.set(link.slug, link.name);
  };
  for (const row of [...product.integrations_as_source, ...product.integrations_as_target]) {
    add(row.source);
    add(row.target);
  }
  // A case-only name tie is a tie in `compareText` (AECI-1840), so the slug, which
  // is unique, settles it: the string alone would leave arrival order in charge.
  return [...bySlug.entries()]
    .sort(
      ([slugA, nameA], [slugB, nameB]) => compareText(nameA, nameB) || compareText(slugA, slugB),
    )
    .map(([, name]) => name);
}

/**
 * The distinct products a vendor publishes, in case-insensitive name order.
 *
 * This used to put the most-integrated product first. AECI-636 PR-B retired
 * `integration_count` as an ordering signal everywhere, and which products a
 * vendor snippet names is a small placement in its own right, so the order is
 * now plain alphabetical (`compareText`, never a bare `.sort()`, per AECI-825).
 */
export function vendorProductNames(vendor: VendorDetail): string[] {
  const seen = new Set<string>();
  const products = vendor.products.filter((p) => {
    if (seen.has(p.slug)) return false;
    seen.add(p.slug);
    return true;
  });
  return products.sort((a, b) => compareText(a.name, b.name)).map((p) => p.name);
}

/**
 * Render up to `max` names as prose: `"A"`, `"A and B"`, `"A, B and C"`. No
 * serial comma, matching the house voice. Returns `''` for an empty list.
 */
export function formatNameList(names: readonly string[], max: number): string {
  const picked = names.slice(0, Math.max(0, max));
  if (picked.length === 0) return '';
  if (picked.length === 1) return picked[0];
  return `${picked.slice(0, -1).join(', ')} and ${picked[picked.length - 1]}`;
}

/**
 * Compose an entity `<meta name="description">` that fits `max` characters
 * (Phase 2 Spec §9.1).
 *
 * `render` takes the formatted name list and returns the data sentence. It is a
 * callback because that sentence is `$localize`d and this module is deliberately
 * Angular-free (see the file header) — the caller owns the message ids, this
 * function owns the budget.
 *
 * The name list shrinks from {@link META_DESCRIPTION_MAX_NAMES} down to one
 * BEFORE the trust line is dropped: a named partner product is worth more in a
 * SERP snippet than the boilerplate is, and the trust line is byte-identical on
 * every page while the names are not. If even one name overflows on its own —
 * only reachable with an unusually long entity name — the sentence is truncated
 * at a word boundary rather than emitted over budget.
 *
 * Returns `null` when there are no names, which is the caller's signal to fall
 * through to the next rung of the §9.1 description ladder. A composed sentence
 * with nothing to name would assert less than the entity's own description does.
 */
export function composeEntityDescription(input: {
  names: readonly string[];
  render: (list: string) => string;
  trustLine: string;
  max?: number;
}): string | null {
  const max = input.max ?? META_DESCRIPTION_MAX;
  const widest = Math.min(input.names.length, META_DESCRIPTION_MAX_NAMES);
  if (widest === 0) return null;

  // Widest first, so the loops below find the most informative form that fits.
  const candidates: string[] = [];
  for (let count = widest; count >= 1; count--) {
    candidates.push(input.render(formatNameList(input.names, count)));
  }

  const withTrust = candidates.find((s) => `${s} ${input.trustLine}`.length <= max);
  if (withTrust) return `${withTrust} ${input.trustLine}`;

  const alone = candidates.find((s) => s.length <= max);
  if (alone) return alone;

  return truncateAtWordBoundary(candidates[candidates.length - 1], max);
}

/**
 * The entity kinds the meta layer knows how to title and classify. Canonical
 * definition lives here (not in `meta.service.ts`, which re-exports it) so the
 * kind→og:type decision is pure-testable in plain Node without booting Angular.
 * `index` joins browse kinds in the `website` bucket — an index page is not an
 * article — while detail kinds map to `article`. See Phase 2 Spec §9.1.
 */
export type EntityKind =
  | 'product'
  | 'vendor'
  | 'integration'
  | 'category'
  | 'audience'
  | 'phase'
  | 'trade'
  | 'index';

const BROWSE_META_KINDS: ReadonlySet<EntityKind> = new Set([
  'category',
  'audience',
  'phase',
  'trade',
]);

const WEBSITE_META_KINDS: ReadonlySet<EntityKind> = new Set([...BROWSE_META_KINDS, 'index']);

export function isBrowseKind(kind: EntityKind): boolean {
  return BROWSE_META_KINDS.has(kind);
}

export function ogTypeForKind(kind: EntityKind): 'article' | 'website' {
  return WEBSITE_META_KINDS.has(kind) ? 'website' : 'article';
}

/**
 * Convert a BCP-47 locale id (Angular's `LOCALE_ID`, e.g. `en-US`) into the
 * Open Graph `language_TERRITORY` form (`en_US`). The language is lowercased and
 * a region subtag (2 letters or 3 digits) is uppercased. Script and variant
 * subtags are dropped, because OG has no slot for them (`zh-Hant-TW` → `zh_TW`).
 * A bare language passes through (`fr`).
 */
export function ogLocaleFor(localeId: string): string {
  const [language, ...rest] = localeId.split(/[-_]/);
  const region = rest.find((part) => /^(?:[A-Za-z]{2}|\d{3})$/.test(part));
  const lang = language.toLowerCase();
  return region ? `${lang}_${region.toUpperCase()}` : lang;
}

/**
 * Build the full Open Graph + Twitter Card tag set in one pass (10 tags).
 *
 * `og:site_name` is deliberately not here: it is static in `apps/web/src/index.html`
 * because it never varies by page or locale (Stage 1 Spec §20.4). `twitter:site`
 * is not emitted because AECi has no X account (AECI-786). Add it here when one exists.
 */
export function buildOgTags(input: OgTagInput): MetaTag[] {
  return [
    { property: 'og:title', content: input.title },
    { property: 'og:description', content: input.description },
    { property: 'og:url', content: input.url },
    { property: 'og:type', content: input.type },
    { property: 'og:image', content: input.image },
    { property: 'og:locale', content: ogLocaleFor(input.locale) },
    { name: 'twitter:card', content: 'summary_large_image' },
    { name: 'twitter:title', content: input.title },
    { name: 'twitter:description', content: input.description },
    { name: 'twitter:image', content: input.image },
  ];
}

/**
 * Build a `schema.org/SoftwareApplication` JSON-LD payload for a product
 * detail page (§9.2). Null / empty source fields are omitted so output is
 * stable.
 *
 * `applicationSubCategory` maps to the first audience because §9.2 names
 * the schema.org field without specifying which AECi taxonomy fills it;
 * audiences are the next-most-specific axis under category.
 *
 * `offers` is intentionally omitted until `VendorLink` carries `website` —
 * tracked in AECI-68.
 *
 * `canonical` is the product page's own canonical URL, used only to derive the
 * node's `@id` via {@link productLdId} (AECI-518). That `@id` is the URI the
 * pair page's `about[]` entries reference, so both sides MUST compose it through
 * the same helper — a hand-built string on either side would silently produce
 * two unrelated nodes instead of one.
 */
export function buildProductJsonLd(
  product: ProductDetail,
  canonical: string,
): SoftwareApplicationLd {
  const ld: SoftwareApplicationLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    '@id': productLdId(originOf(canonical), product.slug),
    name: product.name,
  };
  if (product.description) ld.description = product.description;
  if (product.website) ld.url = product.website;
  const cat = product.categories[0]?.name;
  if (cat) ld.applicationCategory = cat;
  const sub = product.audiences[0]?.name;
  if (sub) ld.applicationSubCategory = sub;
  return ld;
}

/**
 * Build a `schema.org/Organization` JSON-LD payload for a vendor detail page
 * (§9.2). Headquarters is free text, so `address` is set as a plain string rather
 * than a synthesized `PostalAddress`. Both facts come from `company_facts`, which has
 * already passed the company-facts display rule (AECI-1635).
 */
export function buildVendorJsonLd(vendor: VendorDetail): OrganizationLd {
  const ld: OrganizationLd = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: vendor.company_name,
  };
  if (vendor.website) ld.url = vendor.website;
  const logo = shareableLogo(vendor);
  if (logo) ld.logo = logo;
  // AECI-1635: read through the §6.23 display rule, the same values the Company facts
  // panel shows. The API leaves a fact null when no visitor may see it.
  const founded = vendor.company_facts?.founded_year?.value;
  if (founded !== null && founded !== undefined) ld.foundingDate = String(founded);
  const headquarters = vendor.company_facts?.headquarters?.value;
  if (headquarters) ld.address = headquarters;
  return ld;
}

/**
 * Build the home `schema.org/WebSite` JSON-LD with the `SearchAction` that lets
 * Google offer a sitelinks search box (§20.3 — the home JSON-LD item NOT covered
 * by AECI-51's product/vendor structured data). `origin` is the serving origin
 * with no trailing slash (e.g. `https://aecintegrations.com`); the homepage
 * `url` and the `/search?q=` target are composed from it so the structured data
 * follows the serving host (self-referential canonicals, ADR 0011).
 */
export function buildWebSiteJsonLd(input: {
  origin: string;
  name: string;
  alternateNames: readonly string[];
}): WebSiteLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: input.name,
    alternateName: [...input.alternateNames],
    url: `${input.origin}/`,
    potentialAction: {
      '@type': 'SearchAction',
      target: `${input.origin}/search?q={search_term_string}`,
      'query-input': 'required name=search_term_string',
    },
  };
}

/**
 * Build the publisher `schema.org/Organization` JSON-LD for the home page
 * (§20.3 / §20.4) — AECi as the site's publisher. Distinct from
 * `buildVendorJsonLd`, which describes a vendor *entity* on its detail page;
 * this is the directory's own brand. `origin` is the serving origin (no trailing
 * slash); `logo` should be an absolute URL when supplied.
 */
export function buildSiteOrganizationLd(input: {
  origin: string;
  name: string;
  logo?: string;
}): OrganizationLd {
  const ld: OrganizationLd = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: input.name,
    url: `${input.origin}/`,
  };
  if (input.logo) ld.logo = input.logo;
  return ld;
}

/**
 * `schema.org/WebPage` JSON-LD for the product-PAIR page (AECI-518 — the Stage 2
 * resolution of the `STAGE_1_PHASE_2_SPEC.md` §9.2 "no clean schema.org type
 * exists" deferral; the decision record is `STAGE_2_SPEC.md` §8.7).
 *
 * `WebPage` + `about` is the honest model: the page's subject matter is two
 * software products, and `about[].@id` points at each product's own detail-page
 * node so the site reads as one entity graph rather than three islands. The page
 * is NOT itself a `SoftwareApplication` and does not claim to be, and an
 * `ItemList` of mechanisms was rejected — `ItemList` only yields a carousel for
 * types `SoftwareApplication` is not among, so it would be inert markup.
 *
 * `breadcrumb` is an `@id` reference into {@link buildPairBreadcrumbLd}'s node,
 * emitted as a sibling `<script>`. Consumers merge every JSON-LD block on the
 * page into one graph, so the cross-reference resolves.
 */
export interface WebPageLd {
  '@context': 'https://schema.org';
  '@type': 'WebPage';
  '@id': string;
  url: string;
  name: string;
  description: string;
  breadcrumb: { '@id': string };
  about: AboutSoftwareApplicationLd[];
}

/** One `schema.org/ListItem` in a {@link BreadcrumbListLd}. */
export interface BreadcrumbItemLd {
  '@type': 'ListItem';
  position: number;
  name: string;
  /** Omitted on the final crumb — that one IS the current page. */
  item?: string;
}

/** `schema.org/BreadcrumbList` mirroring a page's visible breadcrumb trail. */
export interface BreadcrumbListLd {
  '@context': 'https://schema.org';
  '@type': 'BreadcrumbList';
  '@id': string;
  itemListElement: BreadcrumbItemLd[];
}

/** The URI a product's `SoftwareApplication` node is published under, site-wide. */
export function productLdId(origin: string, slug: string): string {
  return `${origin}/products/${slug}#product`;
}

/** A pair endpoint. `claim_status` decides whether its logo reaches the JSON-LD. */
export type PairSubjectLd = ProductListItem & { claim_status: ClaimStatus };

/** Nest one endpoint product as an `about` node. Null source fields are omitted. */
function aboutProduct(origin: string, product: PairSubjectLd): AboutSoftwareApplicationLd {
  const url = `${origin}/products/${product.slug}`;
  const node: AboutSoftwareApplicationLd = {
    '@type': 'SoftwareApplication',
    '@id': productLdId(origin, product.slug),
    name: product.name,
    url,
  };
  // `ProductListItem` carries no `description`/`website` (unlike `ProductDetail`),
  // which is why `url` is the AECi product page rather than the vendor site — and
  // that is the better target anyway, since it is where the referenced `@id` node
  // is actually published.
  const image = shareableLogo(product);
  if (image) node.image = image;
  if (product.vendor) node.publisher = { '@type': 'Organization', name: product.vendor.name };
  return node;
}

/**
 * Build the pair page's `WebPage` payload. `canonical` is the already
 * query-stripped canonical URL (the resolver's single source of truth, so this
 * needed no change when AECI-340 gave each orientation of a pair with an
 * integration a self-referential canonical); `origin` is its scheme+host via {@link originOf}. `name` and
 * `description` are passed in already `$localize`d so this module stays
 * Angular-free and the structured data can never drift from the `<title>`.
 */
export function buildPairJsonLd(input: {
  canonical: string;
  origin: string;
  name: string;
  description: string;
  context: PairSubjectLd;
  other: PairSubjectLd;
}): WebPageLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${input.canonical}#webpage`,
    url: input.canonical,
    name: input.name,
    description: input.description,
    breadcrumb: { '@id': `${input.canonical}#breadcrumb` },
    about: [aboutProduct(input.origin, input.context), aboutProduct(input.origin, input.other)],
  };
}

/**
 * Build the pair page's `BreadcrumbList`, mirroring the trail the page actually
 * renders (`products-pair.ts`: Home › {context} › Integrations › {other}). Google
 * requires breadcrumb markup to match visible content, so the shape is dictated by
 * the template — including the last crumb being the OTHER product's name rather
 * than the pair title, and the "Integrations" crumb pointing at the context
 * product's `#integrations` section rather than at a route of its own (there is no
 * `/products/:slug/integrations` page; the list lives on the detail page).
 *
 * `homeLabel` and `integrationsLabel` are passed in under the template's own
 * `@@pair.breadcrumb.home` / `@@pair.breadcrumb.integrations` message ids, so a
 * translation can never move the visible text without moving the markup with it.
 * The final crumb omits `item` per schema.org convention for the current page.
 * Before AECI-340 that also kept the payload correct on the non-default
 * orientation, whose canonical then pointed at the other URL.
 */
export function buildPairBreadcrumbLd(input: {
  canonical: string;
  origin: string;
  homeLabel: string;
  integrationsLabel: string;
  context: ProductListItem;
  other: ProductListItem;
}): BreadcrumbListLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    '@id': `${input.canonical}#breadcrumb`,
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: input.homeLabel, item: `${input.origin}/` },
      {
        '@type': 'ListItem',
        position: 2,
        name: input.context.name,
        item: `${input.origin}/products/${input.context.slug}`,
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: input.integrationsLabel,
        item: `${input.origin}/products/${input.context.slug}#integrations`,
      },
      { '@type': 'ListItem', position: 4, name: input.other.name },
    ],
  };
}
