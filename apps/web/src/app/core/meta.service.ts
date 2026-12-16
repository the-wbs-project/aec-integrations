import { DOCUMENT } from '@angular/common';
import { LOCALE_ID, Service, inject } from '@angular/core';
import { Meta, Title } from '@angular/platform-browser';

import type { ProductDetail, VendorDetail } from '@aeci/shared';

import {
  CANONICAL_QUERY_ALLOWLIST,
  SITE_LOGO,
  type EntityKind,
  type PairSubjectLd,
  HOME_OG_IMAGE,
  SITE_ALTERNATE_NAMES,
  SITE_NAME,
  buildOgTags,
  buildPairBreadcrumbLd,
  buildPairJsonLd,
  buildProductJsonLd,
  buildSiteOrganizationLd,
  buildVendorJsonLd,
  buildWebSiteJsonLd,
  fitTitle,
  isBrowseKind,
  ogTypeForKind,
  originOf,
  resolveOgImage,
  stripQueryParams,
  stripQueryParamsExcept,
  truncateAtWordBoundary,
} from './meta.helpers';
import { markdownTwinPath } from './markdown-twin';

/** Resolves a relative canonical; never emitted (a relative canonical stays relative). */
const FALLBACK_BASE = 'http://relative.invalid';

/**
 * The JSON-LD blocks this service knows how to emit, one `<script>` per kind
 * keyed by `data-aeci-jsonld`. `pair` + `breadcrumb` are the product-PAIR page's
 * pair (AECI-518). `plan` is the Managed plan's price on `/vendor-program` (AECI-1431).
 */
export type JsonLdKind =
  | 'product'
  | 'vendor'
  | 'website'
  | 'organization'
  | 'pair'
  | 'breadcrumb'
  | 'plan';

/**
 * Entity kinds the service knows how to title. Defined once in `meta.helpers.ts`
 * and re-exported here so the service's public surface is unchanged.
 *
 * - Detail kinds (`product`, `vendor`, `integration`) get the bare
 *   `"{name} · AEC Integrations"` title and `og:type=article`.
 * - Browse kinds (`category`, `audience`, `phase`) get the
 *   `"{name} tools · AEC Integrations"` variant (the infix is composed into `name`) and `og:type=website`
 *   (per Phase 2 Spec §9.1).
 * - `index` (used by `/products`, `/vendors`, `/integrations`) gets the bare
 *   `"{name} · AEC Integrations"` title (no "tools" infix) and
 *   `og:type=website` — an index is not an article.
 *
 * Every one of them is fitted into the 60-character `TITLE_MAX_LENGTH` budget by
 * `fitTitle` (AECI-1055): the brand suffix goes first, then the caller's
 * `titleFallbacks`, in order. A browse title's last rung is the bare term.
 */
export type { EntityKind };

export interface SetEntityMetaInput {
  entity: EntityKind;
  name: string;
  description: string | null | undefined;
  canonical: string;
  ogImage?: string;
  /**
   * Emit `robots: noindex` for an otherwise-canonical entity page whose current
   * state isn't worth indexing — e.g. a product-PAIR page with no integrations
   * between the two products (thin content; AECI-294). Defaults to indexable.
   * The tag is actively removed when `false` so an in-app navigation OFF a
   * noindexed page back onto an indexable one doesn't leave a stale robots tag.
   */
  noindex?: boolean;
  /**
   * Shorter wordings of `name`, longest first, tried in order once dropping the
   * brand suffix is not enough to fit `TITLE_MAX_LENGTH` (AECI-1055). Each is a
   * whole phrase the resolver composed, never a cut of `name`: the pair page
   * passes `"{c} + {o} integration"` then `"{c} + {o}"`, a product passes its
   * bare name. Only `<title>` and `og:title` use them; JSON-LD keeps `name`.
   */
  titleFallbacks?: readonly string[];
}

/**
 * Centralized SEO metadata composer for every Phase 2 page. Sets `<title>`,
 * description, canonical link, OG/Twitter tags, and (via `setProductJsonLd` /
 * `setVendorJsonLd` / `setPairJsonLd`) JSON-LD script tags. Every method that
 * owns the head calls `clearJsonLd()` first, so structured data always describes
 * the CURRENT route rather than accumulating across an SPA session (AECI-518).
 * Platform-agnostic — `Title`, `Meta`,
 * and `DOCUMENT` all work under `@angular/ssr` AND in the browser, so no
 * `isPlatformBrowser` guards. During SSR these ship in the initial HTML; on an
 * in-app client navigation the resolvers re-invoke them so the head stays
 * correct in the SPA (idempotent upserts; AECI-151). The methods are pure DOM
 * upserts — the platform decision lives in the callers, not here.
 *
 * Spec anchor: docs/STAGE_1_PHASE_2_SPEC.md §9.
 */
@Service()
export class MetaService {
  private readonly title = inject(Title);
  private readonly meta = inject(Meta);
  private readonly document = inject(DOCUMENT);
  private readonly locale = inject(LOCALE_ID);

  setEntityMeta(input: SetEntityMetaInput): void {
    // Drop whatever the PREVIOUS page published before this page publishes its
    // own. Every JSON-LD setter is called by its resolver *after* this method, so
    // clearing first is what makes the head a function of the current route
    // rather than of the navigation history (AECI-518).
    this.clearJsonLd();

    // The "tools" infix is part of the page-specific name, not the brand suffix,
    // so a long browse title sheds the brand first and the infix only after
    // (see `fitTitle`). The bare term is the browse kind's last rung.
    const browse = isBrowseKind(input.entity);
    const name = browse ? $localize`:@@meta.browseTitleName:${input.name}:name: tools` : input.name;
    const suffix = $localize`:@@meta.titleSuffix: · AEC Integrations`;
    const fallbacks = browse ? [input.name] : (input.titleFallbacks ?? []);

    const title = fitTitle(name, suffix, fallbacks);
    this.title.setTitle(title);

    const fallback = $localize`:@@meta.defaultDescription:Software integration directory for the AEC industry.`;
    const description = truncateAtWordBoundary(input.description) || fallback;
    this.meta.updateTag({ name: 'description', content: description });

    // The ONE canonical path that keeps a query param, and only `page` (AECI-803):
    // the paginated listings self-reference so page 2 stops declaring itself a
    // duplicate of page 1. Everything else here — detail, pair, taxonomy index —
    // passes a hardcoded, query-free path, so the allowlist strip is identical to the
    // full strip for them. See `CANONICAL_QUERY_ALLOWLIST` for why nothing else is in
    // the set and what has to move with it if something ever is.
    const canonical = stripQueryParamsExcept(input.canonical, CANONICAL_QUERY_ALLOWLIST);
    this.upsertCanonical(canonical);

    // Indexable by default; noindex only when the caller opts in (e.g. an empty
    // pair page). Clear the tag otherwise so a client nav off a noindexed page
    // doesn't carry the tag onto an indexable one.
    if (input.noindex) this.meta.updateTag({ name: 'robots', content: 'noindex' });
    else this.meta.removeTag('name="robots"');

    const ogType = ogTypeForKind(input.entity);
    const tags = buildOgTags({
      locale: this.locale,
      title,
      description,
      url: canonical,
      type: ogType,
      // Absolute, and never SVG: the default card stands in for an absent or SVG
      // logo (AECI-783).
      image: resolveOgImage(input.ogImage, originOf(canonical)),
    });
    for (const tag of tags) this.meta.updateTag(tag);
  }

  /**
   * Point the canonical, and `og:url` with it, at another page of the same
   * paginated listing (AECI-1904). The listing controller calls this when `?page=`
   * changes on a client navigation, because `setEntityMeta` ran once, when the
   * page was built, and the router reuses the component. Title, description and
   * the other tags stay as `setEntityMeta` (or the term resolver) set them.
   * `page` is the only query param kept, as in `setEntityMeta`.
   */
  setListingCanonical(href: string): void {
    const canonical = stripQueryParamsExcept(href, CANONICAL_QUERY_ALLOWLIST);
    this.upsertCanonical(canonical);
    this.meta.updateTag({ property: 'og:url', content: canonical });
  }

  /**
   * Meta for a "not found" response on a detail route. Sets a noindex robots
   * meta so the panel-bodied 404 never gets indexed (the inline panel is a
   * stopgap until AECI-62 lands the global 404 shell — even then, the panel's
   * URL is the entity URL the visitor typed, so we want crawlers to skip).
   * Title and description are deliberately generic — we know the slug missed
   * but not what the visitor meant.
   *
   * Spec anchors: Stage 1 Spec §9.1b ("Pinned 404 trap" — never index a 404)
   * and §20.7 (404 page noindex). Pairs with `RESPONSE_INIT.status = 404`
   * set by the resolver so the runtime emits a real HTTP 404 with
   * `NOT_FOUND_TTL`.
   */
  setNotFoundMeta(input: { kind: EntityKind; slug: string; canonical: string }): void {
    this.clearJsonLd();

    const title = $localize`:@@meta.notFoundTitle:Not found · AEC Integrations`;
    const description = $localize`:@@meta.notFoundDescription:The page you were looking for could not be found.`;

    this.title.setTitle(title);
    this.meta.updateTag({ name: 'description', content: description });
    this.meta.updateTag({ name: 'robots', content: 'noindex' });
    this.upsertCanonical(stripQueryParams(input.canonical), { markdown: false });
  }

  /**
   * Meta for the `/search` results page (AECI-142 / §4.6). Search-results pages
   * aren't canonical content, so they carry `robots: noindex` — same noindex
   * treatment as a 404, but with a real (200) page. Title/description are
   * generic (the page has no entity); canonical self-references `/search`
   * (query-stripped, so `?q=…` variants don't fork the canonical). Set from the
   * component constructor so the noindex ships in the SSR HTML head AND is
   * refreshed on an in-app client navigation onto `/search`.
   */
  setSearchMeta(input: { canonical: string }): void {
    this.clearJsonLd();

    const title = $localize`:@@meta.searchTitle:Search · AEC Integrations`;
    const description = $localize`:@@meta.searchDescription:Search the AEC software integration directory by product or vendor.`;

    this.title.setTitle(title);
    this.meta.updateTag({ name: 'description', content: description });
    this.meta.updateTag({ name: 'robots', content: 'noindex' });
    this.upsertCanonical(stripQueryParams(input.canonical));
  }

  /**
   * Meta + structured data for the home page (`/`, AECI-186 / §20.3–§20.6).
   * Unlike the entity pages, the home `<title>` and description are STATIC (they
   * don't depend on fetched data), so this is set from the `Home` component
   * constructor — like `setSearchMeta` — and the stats resolver stays narrow.
   * Home is indexable, so no `robots` tag is set (cf. `setNotFoundMeta` /
   * `setSearchMeta`, which both noindex).
   *
   * OG/Twitter point at the dedicated 1200×630 home share card (`HOME_OG_IMAGE`,
   * AECI-276) — an absolute URL, with an `og:image:alt` / `twitter:image:alt`
   * pair — not the default card.
   *
   * Emits, beyond `<title>` + description + canonical + OG/Twitter
   * (`og:type=website`), the two home-specific JSON-LD items not covered by
   * AECI-51's product/vendor structured data: the §20.3 `WebSite` (with a
   * `SearchAction` for Google's sitelinks search box) and a publisher
   * `Organization` (whose `logo` is the square stacked logo, `SITE_LOGO`, not
   * the share card).
   * Both are derived from the serving origin so they follow the self-referential
   * canonical (ADR 0011). No `aggregateRating`/`Review` LD: nothing is verified
   * and the launch corpus is not an honest basis for star ratings (§20.3).
   */
  setHomeMeta(input: { canonical: string }): void {
    this.clearJsonLd();

    const title = $localize`:@@meta.homeTitle:AEC Integrations: the independent integration directory`;
    const description = $localize`:@@meta.homeDescription:The independent directory of AEC software integrations. No pay-for-placement.`;

    this.title.setTitle(title);
    this.meta.updateTag({ name: 'description', content: description });

    const canonical = stripQueryParams(input.canonical);
    this.upsertCanonical(canonical);

    const origin = originOf(canonical);
    // The home is the highest-value share surface (the Stage 1 success metric is
    // "buyers send the link to colleagues"), so its og:image is the dedicated
    // 1200×630 card, made absolute like every other page's (AECI-783).
    const ogImage = resolveOgImage(HOME_OG_IMAGE, origin);
    const ogImageAlt = $localize`:@@meta.homeOgImageAlt:AEC Integrations: the independent directory of AEC software integrations.`;
    const tags = buildOgTags({
      locale: this.locale,
      title,
      description,
      url: canonical,
      type: 'website',
      image: ogImage,
    });
    for (const tag of tags) this.meta.updateTag(tag);
    // `buildOgTags` covers the 10 shared tags; the image-alt pair is home-only, so
    // set it here rather than widening the helper (and perturbing entity callers).
    this.meta.updateTag({ property: 'og:image:alt', content: ogImageAlt });
    this.meta.updateTag({ name: 'twitter:image:alt', content: ogImageAlt });

    this.upsertJsonLdScript(
      'website',
      buildWebSiteJsonLd({ origin, name: SITE_NAME, alternateNames: SITE_ALTERNATE_NAMES }),
    );
    this.upsertJsonLdScript(
      'organization',
      buildSiteOrganizationLd({ origin, name: SITE_NAME, logo: `${origin}${SITE_LOGO}` }),
    );
  }

  /**
   * Meta for a static content page with hand-authored copy — `/about`
   * (AECI-238) and the `/legal/*` pages (Phase 7.2). Like `setHomeMeta`
   * but WITHOUT the WebSite/Organization JSON-LD: sets `<title>`, description, a
   * self-referential canonical, and OG/Twitter tags (`og:type=website`). The caller
   * passes the full title (e.g. `"About · AEC Integrations"`), mirroring
   * `setSearchMeta` / `setHomeMeta`. Set from the component constructor so it ships
   * in the SSR HTML head AND refreshes on an in-app navigation onto the route.
   *
   * `noindex: true` adds a `robots: noindex` tag for transactional pages that must
   * not be indexed — e.g. the tokenized `/unsubscribe` page (AECI-537), whose URL
   * carries a per-subscriber token (contrast `/about` / `/legal`, which stay
   * indexable). Default is indexable (no `robots` tag), matching `setHomeMeta`.
   *
   * `ogImage` and `ogImageAlt` (AECI-1283) give a static page its own share card,
   * the way `setHomeMeta` does for `/`. The image is emitted as an ABSOLUTE URL: a
   * site-relative path is resolved against the canonical's origin. The alt text
   * goes out as an `og:image:alt` / `twitter:image:alt` pair. `/vendor-program` is
   * the first caller. Without them the page gets the `DEFAULT_OG_IMAGE` card,
   * and any image-alt pair a previous page set is removed, so a client nav cannot
   * carry a stale one.
   */
  setStaticPageMeta(input: {
    title: string;
    description: string;
    canonical: string;
    noindex?: boolean;
    ogImage?: string;
    ogImageAlt?: string;
  }): void {
    this.clearJsonLd();

    this.title.setTitle(input.title);
    this.meta.updateTag({ name: 'description', content: input.description });

    // Indexable by default; noindex only when the caller opts in (e.g. the
    // tokenized `/unsubscribe` page). Clear the tag otherwise so a client nav off
    // a noindexed page onto an indexable one (`/about`, `/legal/*`) doesn't carry
    // the stale tag — same guard as `setEntityMeta`.
    if (input.noindex) this.meta.updateTag({ name: 'robots', content: 'noindex' });
    else this.meta.removeTag('name="robots"');

    const canonical = stripQueryParams(input.canonical);
    this.upsertCanonical(canonical);

    // Absolute, and never SVG (AECI-783). The alt text describes the caller's own
    // card, so it goes out only when that card is the image actually emitted.
    const origin = originOf(canonical);
    const ogImage = resolveOgImage(input.ogImage, origin);
    const ownCard = input.ogImage !== undefined && ogImage !== resolveOgImage(undefined, origin);
    const tags = buildOgTags({
      locale: this.locale,
      title: input.title,
      description: input.description,
      url: canonical,
      type: 'website',
      image: ogImage,
    });
    for (const tag of tags) this.meta.updateTag(tag);

    if (ownCard && input.ogImageAlt) {
      this.meta.updateTag({ property: 'og:image:alt', content: input.ogImageAlt });
      this.meta.updateTag({ name: 'twitter:image:alt', content: input.ogImageAlt });
    } else {
      this.meta.removeTag('property="og:image:alt"');
      this.meta.removeTag('name="twitter:image:alt"');
    }
  }

  setProductJsonLd(product: ProductDetail, canonical: string): void {
    this.upsertJsonLdScript('product', buildProductJsonLd(product, stripQueryParams(canonical)));
  }

  setVendorJsonLd(vendor: VendorDetail): void {
    this.upsertJsonLdScript('vendor', buildVendorJsonLd(vendor));
  }

  /**
   * Structured data for the product-PAIR page (AECI-518) — the Stage 2
   * resolution of the `STAGE_1_PHASE_2_SPEC.md` §9.2 integration-JSON-LD
   * deferral. Two sibling blocks: a `WebPage` whose `about` names both endpoint
   * products, and the `BreadcrumbList` mirroring the page's visible trail. They
   * cross-reference by `@id`; consumers merge every block on a page into one
   * graph, so two scripts and one `@graph` are equivalent — two matches the
   * existing per-kind upsert shape (`setHomeMeta` already emits two).
   *
   * The caller emits this ONLY for an indexable pair — see the resolver. Because
   * `setEntityMeta` clears first, the noindex branch needs no explicit removal.
   */
  setPairJsonLd(input: {
    canonical: string;
    name: string;
    description: string;
    homeLabel: string;
    integrationsLabel: string;
    context: PairSubjectLd;
    other: PairSubjectLd;
  }): void {
    const canonical = stripQueryParams(input.canonical);
    const origin = originOf(canonical);
    this.upsertJsonLdScript('pair', buildPairJsonLd({ ...input, canonical, origin }));
    this.upsertJsonLdScript(
      'breadcrumb',
      buildPairBreadcrumbLd({
        canonical,
        origin,
        homeLabel: input.homeLabel,
        integrationsLabel: input.integrationsLabel,
        context: input.context,
        other: input.other,
      }),
    );
  }

  private upsertCanonical(href: string, options: { markdown?: boolean } = {}): void {
    const head = this.document.head;
    let link = head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    if (!link) {
      link = this.document.createElement('link');
      link.setAttribute('rel', 'canonical');
      head.appendChild(link);
    }
    link.setAttribute('href', href);
    this.upsertMarkdownAlternate(options.markdown === false ? null : href);
  }

  /**
   * AECI-1433 — `<link rel="alternate" type="text/markdown">` naming the page's Markdown
   * copy (`markdown-twin.ts`), derived from the canonical so the two always agree. Removed
   * on a page with no copy, so an in-app navigation never carries one over.
   */
  private upsertMarkdownAlternate(canonical: string | null): void {
    const head = this.document.head;
    let link = head.querySelector(
      'link[rel="alternate"][type="text/markdown"]',
    ) as HTMLLinkElement | null;
    let twinHref: string | null = null;
    if (canonical !== null) {
      const url = new URL(canonical, FALLBACK_BASE);
      const twin = markdownTwinPath(url.pathname);
      if (twin !== null) {
        url.pathname = twin;
        twinHref = url.origin === FALLBACK_BASE ? `${url.pathname}${url.search}` : url.toString();
      }
    }
    if (twinHref === null) {
      link?.remove();
      return;
    }
    if (!link) {
      link = this.document.createElement('link');
      link.setAttribute('rel', 'alternate');
      link.setAttribute('type', 'text/markdown');
      head.appendChild(link);
    }
    link.setAttribute('href', twinHref);
  }

  /**
   * Remove every JSON-LD block this service owns, identified by the
   * `data-aeci-jsonld` attribute `upsertJsonLdScript` stamps on each script.
   *
   * Called first by every method that takes ownership of the head, so a page
   * publishes exactly its own structured data. Before AECI-518 only
   * `setNotFoundMeta` / `setSearchMeta` did this, which meant an in-app
   * navigation off a product or vendor detail page carried that page's
   * `SoftwareApplication` / `Organization` block onto the pair, taxonomy-browse,
   * `/about`, and `/legal/*` pages — all of which set meta but publish no LD of
   * their own. SSR was always clean (a fresh per-URL app), so this only ever
   * misdescribed the client-navigated SPA — which is still what a JS-rendering
   * crawler sees.
   */
  private clearJsonLd(): void {
    for (const script of this.document.head.querySelectorAll(
      'script[type="application/ld+json"][data-aeci-jsonld]',
    )) {
      script.remove();
    }
  }

  /**
   * Publish one JSON-LD block of `kind`, replacing any block of the same kind.
   * Public for `/vendor-program`, which builds its `plan` payload in its own lazy
   * chunk (AECI-1431). A page calls it after `setStaticPageMeta`, which clears
   * every block first. A wrapper method here would cost initial-bundle bytes,
   * and the budget has none to spare.
   */
  upsertJsonLdScript(kind: JsonLdKind, payload: object): void {
    const head = this.document.head;
    const selector = `script[type="application/ld+json"][data-aeci-jsonld="${kind}"]`;
    let script = head.querySelector(selector) as HTMLScriptElement | null;
    if (!script) {
      script = this.document.createElement('script');
      script.setAttribute('type', 'application/ld+json');
      script.setAttribute('data-aeci-jsonld', kind);
      head.appendChild(script);
    }
    // Escape `<`, `>` and `&` as JSON unicode escapes (AECI-2420), so no vendor or
    // curator text can close this script element or open a comment, whatever the
    // SSR serializer does. `\u003c` and friends parse back to the same string.
    script.textContent = JSON.stringify(payload).replace(
      /[<>&]/g,
      (ch) => `\\u00${ch.charCodeAt(0).toString(16)}`,
    );
  }
}
