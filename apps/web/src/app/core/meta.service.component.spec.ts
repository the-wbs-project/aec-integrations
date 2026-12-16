/**
 * Focused tests for `MetaService.setNotFoundMeta` (AECI-57). The pre-existing
 * `setEntityMeta` / `setProductJsonLd` paths are exercised by the preview
 * route + the resolver spec; this file only pins the 404 contract added in
 * AECI-57: noindex meta, canonical link, JSON-LD purge — plus, since AECI-518,
 * the `clearJsonLd` invariant that made that purge universal and the pair
 * page's two new blocks.
 */
import { DOCUMENT } from '@angular/common';
import { LOCALE_ID, type Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Meta, Title } from '@angular/platform-browser';
import { beforeEach, describe, expect, it } from 'vitest';

import { buildManagedPlanJsonLd } from '../vendor-program/managed-plan-json-ld';
import type { PairSubjectLd } from './meta.helpers';
import { MetaService } from './meta.service';

function setup(extraProviders: Provider[] = []): { service: MetaService; doc: Document } {
  TestBed.configureTestingModule({
    providers: [Meta, Title, MetaService, ...extraProviders],
  });
  return {
    service: TestBed.inject(MetaService),
    doc: TestBed.inject(DOCUMENT),
  };
}

describe('MetaService.setNotFoundMeta', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    // Clean any meta/links lingering from previous suites.
    const head = document.head;
    for (const el of head.querySelectorAll(
      'meta[name="description"], meta[name="robots"], link[rel="canonical"], script[data-aeci-jsonld]',
    )) {
      el.remove();
    }
    document.title = '';
  });

  it('sets title, generic description, noindex robots, and canonical link', () => {
    const { service, doc } = setup();

    service.setNotFoundMeta({
      kind: 'product',
      slug: 'missing',
      canonical: 'https://aecintegrations.com/products/missing',
    });

    expect(doc.title).toBe('Not found · AEC Integrations');

    const desc = doc.head.querySelector('meta[name="description"]') as HTMLMetaElement | null;
    expect(desc?.getAttribute('content')).toBe('The page you were looking for could not be found.');

    const robots = doc.head.querySelector('meta[name="robots"]') as HTMLMetaElement | null;
    expect(robots?.getAttribute('content')).toBe('noindex');

    const canonical = doc.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    expect(canonical?.getAttribute('href')).toBe('https://aecintegrations.com/products/missing');
  });

  it('strips query params and fragments from the canonical URL', () => {
    const { service, doc } = setup();

    service.setNotFoundMeta({
      kind: 'product',
      slug: 'missing',
      canonical: 'https://aecintegrations.com/products/missing?utm_source=email#section',
    });

    const canonical = doc.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    expect(canonical?.getAttribute('href')).toBe('https://aecintegrations.com/products/missing');
  });

  it('removes any stale JSON-LD scripts left from a prior render', () => {
    const { service, doc } = setup();
    // Seed a stale JSON-LD script (as if a prior render had set product data).
    const stale = doc.createElement('script');
    stale.setAttribute('type', 'application/ld+json');
    stale.setAttribute('data-aeci-jsonld', 'product');
    stale.textContent = '{"@type":"SoftwareApplication"}';
    doc.head.appendChild(stale);

    service.setNotFoundMeta({
      kind: 'product',
      slug: 'missing',
      canonical: 'https://aecintegrations.com/products/missing',
    });

    expect(
      doc.head.querySelectorAll('script[type="application/ld+json"][data-aeci-jsonld]'),
    ).toHaveLength(0);
  });
});

describe('MetaService.setHomeMeta', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    const head = document.head;
    for (const el of head.querySelectorAll(
      'meta[name="description"], meta[name="robots"], meta[property^="og:"], meta[name^="twitter:"], link[rel="canonical"], script[data-aeci-jsonld]',
    )) {
      el.remove();
    }
    document.title = '';
  });

  it('sets the static home title, description, canonical, and website OG type', () => {
    const { service, doc } = setup();

    service.setHomeMeta({ canonical: 'https://aecintegrations.com/' });

    expect(doc.title).toContain('AEC Integrations');

    const desc = doc.head.querySelector('meta[name="description"]') as HTMLMetaElement | null;
    expect(desc?.getAttribute('content')).toBe(
      'The independent directory of AEC software integrations. No pay-for-placement.',
    );
    // AECI-1316: vendors write some product copy, so "no vendor marketing" is untrue.
    expect(desc?.getAttribute('content')).not.toContain('vendor marketing');

    // Home is indexable — no robots tag.
    expect(doc.head.querySelector('meta[name="robots"]')).toBeNull();

    const canonical = doc.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    expect(canonical?.getAttribute('href')).toBe('https://aecintegrations.com/');

    const ogType = doc.head.querySelector('meta[property="og:type"]') as HTMLMetaElement | null;
    expect(ogType?.getAttribute('content')).toBe('website');
    const ogUrl = doc.head.querySelector('meta[property="og:url"]') as HTMLMetaElement | null;
    expect(ogUrl?.getAttribute('content')).toBe('https://aecintegrations.com/');
    // AECI-786: og:locale follows LOCALE_ID (en-US by default) in OG's underscore form.
    const ogLocale = doc.head.querySelector('meta[property="og:locale"]') as HTMLMetaElement | null;
    expect(ogLocale?.getAttribute('content')).toBe('en_US');

    // og:image / twitter:image point at the dedicated, ABSOLUTE home share card
    // (AECI-276) — not the relative monogram fallback.
    const ogImage = doc.head.querySelector('meta[property="og:image"]') as HTMLMetaElement | null;
    expect(ogImage?.getAttribute('content')).toBe(
      'https://aecintegrations.com/branding/home-og.png',
    );
    const twitterImage = doc.head.querySelector(
      'meta[name="twitter:image"]',
    ) as HTMLMetaElement | null;
    expect(twitterImage?.getAttribute('content')).toBe(
      'https://aecintegrations.com/branding/home-og.png',
    );

    // Both image-alt tags are present and non-empty (accessibility for the share
    // preview; the card is the highest-value marketing surface).
    const ogImageAlt = doc.head.querySelector(
      'meta[property="og:image:alt"]',
    ) as HTMLMetaElement | null;
    expect(ogImageAlt?.getAttribute('content')).toBeTruthy();
    const twitterImageAlt = doc.head.querySelector(
      'meta[name="twitter:image:alt"]',
    ) as HTMLMetaElement | null;
    expect(twitterImageAlt?.getAttribute('content')).toBeTruthy();
  });

  it('strips query params from the canonical and derives the origin for JSON-LD', () => {
    const { service, doc } = setup();

    service.setHomeMeta({ canonical: 'https://aecintegrations.com/?utm_source=x#frag' });

    const canonical = doc.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    expect(canonical?.getAttribute('href')).toBe('https://aecintegrations.com/');

    const website = doc.head.querySelector(
      'script[type="application/ld+json"][data-aeci-jsonld="website"]',
    ) as HTMLScriptElement | null;
    const parsed = JSON.parse(website?.textContent ?? '{}');
    expect(parsed['@type']).toBe('WebSite');
    expect(parsed.name).toBe('AEC Integrations');
    expect(parsed.alternateName).toEqual(['AECi']);
    expect(parsed.url).toBe('https://aecintegrations.com/');
    expect(parsed.potentialAction.target).toBe(
      'https://aecintegrations.com/search?q={search_term_string}',
    );
  });

  it('upserts both the WebSite and publisher Organization JSON-LD scripts', () => {
    const { service, doc } = setup();

    service.setHomeMeta({ canonical: 'https://aecintegrations.com/' });

    const scripts = doc.head.querySelectorAll(
      'script[type="application/ld+json"][data-aeci-jsonld]',
    );
    const kinds = Array.from(scripts).map((s) => s.getAttribute('data-aeci-jsonld'));
    expect(kinds).toEqual(expect.arrayContaining(['website', 'organization']));

    const org = doc.head.querySelector(
      'script[type="application/ld+json"][data-aeci-jsonld="organization"]',
    ) as HTMLScriptElement | null;
    const parsed = JSON.parse(org?.textContent ?? '{}');
    expect(parsed['@type']).toBe('Organization');
    expect(parsed.name).toBe('AEC Integrations');
    expect(parsed.logo).toBe('https://aecintegrations.com/branding/stacked-logo-512.png');
  });

  it('is idempotent — re-applying does not duplicate JSON-LD scripts', () => {
    const { service, doc } = setup();

    service.setHomeMeta({ canonical: 'https://aecintegrations.com/' });
    service.setHomeMeta({ canonical: 'https://aecintegrations.com/' });

    expect(
      doc.head.querySelectorAll('script[type="application/ld+json"][data-aeci-jsonld="website"]'),
    ).toHaveLength(1);
    expect(
      doc.head.querySelectorAll(
        'script[type="application/ld+json"][data-aeci-jsonld="organization"]',
      ),
    ).toHaveLength(1);
  });
});

describe('MetaService.setStaticPageMeta', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    const head = document.head;
    for (const el of head.querySelectorAll(
      'meta[name="description"], meta[name="robots"], meta[property^="og:"], meta[name^="twitter:"], link[rel="canonical"], script[data-aeci-jsonld]',
    )) {
      el.remove();
    }
    document.title = '';
  });

  it('adds a noindex robots tag when noindex is opted in (e.g. /unsubscribe)', () => {
    const { service, doc } = setup();

    service.setStaticPageMeta({
      title: 'Unsubscribe · AEC Integrations',
      description: 'Unsubscribe from the AEC Integrations mailing list.',
      canonical: 'https://aecintegrations.com/unsubscribe',
      noindex: true,
    });

    const robots = doc.head.querySelector('meta[name="robots"]') as HTMLMetaElement | null;
    expect(robots?.getAttribute('content')).toBe('noindex');
  });

  it('removes a stale robots tag when noindex is absent, so an in-app nav off a noindexed page onto /about does not leave the page noindexed', () => {
    const { service, doc } = setup();

    // Simulate landing on a noindexed static page first (e.g. /unsubscribe)…
    service.setStaticPageMeta({
      title: 'Unsubscribe · AEC Integrations',
      description: 'Unsubscribe from the AEC Integrations mailing list.',
      canonical: 'https://aecintegrations.com/unsubscribe',
      noindex: true,
    });
    expect(doc.head.querySelector('meta[name="robots"]')).not.toBeNull();

    // …then an in-app (SPA) navigation onto an indexable static page (/about),
    // which sets its meta without noindex. The stale robots tag must be cleared.
    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About AEC Integrations.',
      canonical: 'https://aecintegrations.com/about',
    });

    expect(doc.head.querySelector('meta[name="robots"]')).toBeNull();
  });

  const content = (doc: Document, selector: string): string | null | undefined =>
    doc.head.querySelector(selector)?.getAttribute('content');

  // AECI-786: og:locale is derived from the active locale, not hardcoded, so a
  // second locale build emits its own value.
  it('derives og:locale from LOCALE_ID', () => {
    const { service, doc } = setup([{ provide: LOCALE_ID, useValue: 'fr-CA' }]);

    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About AEC Integrations.',
      canonical: 'https://aecintegrations.com/about',
    });

    expect(content(doc, 'meta[property="og:locale"]')).toBe('fr_CA');
  });

  it('falls back to the absolute default card and no image-alt when no ogImage is passed', () => {
    const { service, doc } = setup();

    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About AEC Integrations.',
      canonical: 'https://aecintegrations.com/about',
    });

    expect(content(doc, 'meta[property="og:image"]')).toBe(
      'https://aecintegrations.com/branding/default-og.png',
    );
    expect(doc.head.querySelector('meta[property="og:image:alt"]')).toBeNull();
    expect(doc.head.querySelector('meta[name="twitter:image:alt"]')).toBeNull();
  });

  // AECI-1283: a static page's own share card, emitted the way `setHomeMeta` emits
  // the home card: an absolute URL plus an image-alt pair.
  it('resolves a site-relative ogImage to an absolute URL and sets the image-alt pair', () => {
    const { service, doc } = setup();

    service.setStaticPageMeta({
      title: 'For vendors · AEC Integrations',
      description: 'For vendors.',
      canonical: 'https://aecintegrations.com/vendor-program?utm_source=linkedin',
      ogImage: '/branding/vendor-program-og.png',
      ogImageAlt: 'The vendor card.',
    });

    const abs = 'https://aecintegrations.com/branding/vendor-program-og.png';
    expect(content(doc, 'meta[property="og:image"]')).toBe(abs);
    expect(content(doc, 'meta[name="twitter:image"]')).toBe(abs);
    expect(content(doc, 'meta[property="og:image:alt"]')).toBe('The vendor card.');
    expect(content(doc, 'meta[name="twitter:image:alt"]')).toBe('The vendor card.');
    expect(doc.head.querySelector('meta[name="robots"]')).toBeNull();
  });

  it('passes an already-absolute ogImage through unchanged', () => {
    const { service, doc } = setup();

    service.setStaticPageMeta({
      title: 'For vendors · AEC Integrations',
      description: 'For vendors.',
      canonical: 'https://aecintegrations.com/vendor-program',
      ogImage: 'https://cdn.example.com/card.png',
      ogImageAlt: 'A card.',
    });

    expect(content(doc, 'meta[property="og:image"]')).toBe('https://cdn.example.com/card.png');
  });

  it('drops a stale image-alt pair on a client nav onto a page with no card', () => {
    const { service, doc } = setup();

    service.setStaticPageMeta({
      title: 'For vendors · AEC Integrations',
      description: 'For vendors.',
      canonical: 'https://aecintegrations.com/vendor-program',
      ogImage: '/branding/vendor-program-og.png',
      ogImageAlt: 'The vendor card.',
    });
    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About AEC Integrations.',
      canonical: 'https://aecintegrations.com/about',
    });

    expect(content(doc, 'meta[property="og:image"]')).toBe(
      'https://aecintegrations.com/branding/default-og.png',
    );
    expect(doc.head.querySelector('meta[property="og:image:alt"]')).toBeNull();
    expect(doc.head.querySelector('meta[name="twitter:image:alt"]')).toBeNull();
  });
});

// ── AECI-518 ────────────────────────────────────────────────────────────────
// `clearJsonLd` + the product-PAIR blocks. The clearing half is the fix for a
// real pre-existing defect: before this, only `setNotFoundMeta` / `setSearchMeta`
// purged, so an in-app navigation off a product or vendor detail page carried
// that page's structured data onto every page that sets meta but publishes no LD
// of its own.

const LD_SELECTOR = 'script[type="application/ld+json"][data-aeci-jsonld]';

function resetHead(): void {
  TestBed.resetTestingModule();
  for (const el of document.head.querySelectorAll(
    'meta[name="description"], meta[name="robots"], meta[property^="og:"], meta[name^="twitter:"], link[rel="canonical"], script[data-aeci-jsonld]',
  )) {
    el.remove();
  }
  document.title = '';
}

/** Seed structured data as if a prior route had published it. */
function seedStaleLd(doc: Document, kind: string): void {
  const stale = doc.createElement('script');
  stale.setAttribute('type', 'application/ld+json');
  stale.setAttribute('data-aeci-jsonld', kind);
  stale.textContent = '{"@type":"SoftwareApplication"}';
  doc.head.appendChild(stale);
}

function ldKinds(doc: Document): string[] {
  return Array.from(doc.head.querySelectorAll(LD_SELECTOR)).map(
    (s) => s.getAttribute('data-aeci-jsonld') ?? '',
  );
}

function pairProduct(overrides: Partial<PairSubjectLd> = {}): PairSubjectLd {
  const base: PairSubjectLd = {
    claim_status: 'claimed',
    id: '00000000-0000-0000-0000-000000000001',
    slug: 'revit',
    name: 'Revit',
    logo_url: null,
    product_role: 'application',
    connector_kind: null,
    vendor: null,
    integration_count: 3,
    review_count: 0,
    rating_overall_avg: null,
    rating_onboarding_avg: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-06-01T00:00:00.000Z',
  };
  return { ...base, ...overrides };
}

describe('MetaService JSON-LD lifecycle (AECI-518)', () => {
  beforeEach(resetHead);

  // The regression this fixes. `/products/:slug` publishes a SoftwareApplication;
  // the pair page and the taxonomy-browse pages publish their own or none. Before
  // AECI-518 `setEntityMeta` never purged, so the product block rode along.
  it.each([
    ['product', 'a detail page'],
    ['vendor', 'a vendor page'],
    ['website', 'the home page'],
  ])('setEntityMeta drops a stale "%s" block left by %s', (kind) => {
    const { service, doc } = setup();
    seedStaleLd(doc, kind);

    service.setEntityMeta({
      entity: 'category',
      name: 'Scheduling',
      description: 'Scheduling tools.',
      canonical: 'https://aecintegrations.com/categories/scheduling',
    });

    expect(ldKinds(doc)).toEqual([]);
  });

  it('setStaticPageMeta drops stale structured data (/about, /legal/*)', () => {
    const { service, doc } = setup();
    seedStaleLd(doc, 'product');

    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About AEC Integrations.',
      canonical: 'https://aecintegrations.com/about',
    });

    expect(ldKinds(doc)).toEqual([]);
  });

  it('setHomeMeta drops stale detail LD before publishing its own two', () => {
    const { service, doc } = setup();
    seedStaleLd(doc, 'product');

    service.setHomeMeta({ canonical: 'https://aecintegrations.com/' });

    expect(ldKinds(doc).sort()).toEqual(['organization', 'website']);
  });

  it('setSearchMeta drops stale structured data', () => {
    const { service, doc } = setup();
    seedStaleLd(doc, 'pair');

    service.setSearchMeta({ canonical: 'https://aecintegrations.com/search' });

    expect(ldKinds(doc)).toEqual([]);
  });

  // `/search` queries products and vendors only, so the description must not
  // promise integration results (AECI-985).
  it('setSearchMeta describes the products-and-vendors scope', () => {
    const { service, doc } = setup();

    service.setSearchMeta({ canonical: 'https://aecintegrations.com/search' });

    const description = doc.head.querySelector('meta[name="description"]')?.getAttribute('content');
    expect(description).toBe('Search the AEC software integration directory by product or vendor.');
  });
});

describe('MetaService.setPairJsonLd', () => {
  const CANONICAL = 'https://aecintegrations.com/products/procore/integrations/revit';

  function applyPair(service: MetaService, canonical = CANONICAL): void {
    service.setPairJsonLd({
      canonical,
      name: 'Procore and Revit integrations',
      description: 'How Procore and Revit exchange data across their integrations.',
      homeLabel: 'Home',
      integrationsLabel: 'Integrations',
      context: pairProduct({ slug: 'procore', name: 'Procore' }),
      other: pairProduct(),
    });
  }

  beforeEach(resetHead);

  it('publishes exactly two blocks: pair + breadcrumb', () => {
    const { service, doc } = setup();
    applyPair(service);
    expect(ldKinds(doc).sort()).toEqual(['breadcrumb', 'pair']);
  });

  it('writes parseable JSON whose @ids cross-reference', () => {
    const { service, doc } = setup();
    applyPair(service);

    const page = JSON.parse(
      doc.head.querySelector(`${LD_SELECTOR}[data-aeci-jsonld="pair"]`)?.textContent ?? '{}',
    );
    const crumbs = JSON.parse(
      doc.head.querySelector(`${LD_SELECTOR}[data-aeci-jsonld="breadcrumb"]`)?.textContent ?? '{}',
    );

    expect(page['@type']).toBe('WebPage');
    expect(crumbs['@type']).toBe('BreadcrumbList');
    expect(page.breadcrumb['@id']).toBe(crumbs['@id']);
    expect(page.about.map((n: { name: string }) => n.name)).toEqual(['Procore', 'Revit']);
  });

  // The pair route carries `?context_version=` / `?other_version=` selectors
  // (AECI-303) and `?view=` (Stage 1.5 §8). None may reach the structured data,
  // for the same reason none reach the canonical.
  it('strips query params so a version selection never reaches the payload', () => {
    const { service, doc } = setup();
    applyPair(service, `${CANONICAL}?context_version=2024&view=basic#flows`);

    const page = JSON.parse(
      doc.head.querySelector(`${LD_SELECTOR}[data-aeci-jsonld="pair"]`)?.textContent ?? '{}',
    );
    expect(page.url).toBe(CANONICAL);
    expect(page['@id']).toBe(`${CANONICAL}#webpage`);
  });

  it('is idempotent — re-applying does not duplicate either block', () => {
    const { service, doc } = setup();
    applyPair(service);
    applyPair(service);
    expect(doc.head.querySelectorAll(LD_SELECTOR)).toHaveLength(2);
  });

  // `upsertJsonLdScript` escapes `<`, `>` and `&` as JSON unicode escapes, so
  // SSR serialization cannot break out of the element (AECI-2420). A product
  // name is curator- or vendor-supplied text, so this is a real injection path.
  it('escapes a </script> sequence in a product name', () => {
    const { service, doc } = setup();
    service.setPairJsonLd({
      canonical: CANONICAL,
      name: 'Pair',
      description: 'Pair.',
      homeLabel: 'Home',
      integrationsLabel: 'Integrations',
      context: pairProduct({ slug: 'evil', name: '</script><script>alert(1)</script>' }),
      other: pairProduct(),
    });

    const raw =
      doc.head.querySelector(`${LD_SELECTOR}[data-aeci-jsonld="pair"]`)?.textContent ?? '';
    expect(raw).not.toMatch(/[<>&]/);
    expect(raw).toContain('\\u003c/script\\u003e');
    // Still valid JSON, and it parses back to the original text.
    expect(JSON.parse(raw).about[0].name).toBe('</script><script>alert(1)</script>');
  });

  // The old escape matched `</script>` exactly, so `</script >`, `</SCRIPT\n>`
  // and `<!--` got through. Escaping every `<`, `>` and `&` covers them all.
  it('escapes every <, > and & whatever follows them (AECI-2420)', () => {
    const { service, doc } = setup();
    const name = '</script ><!-- a & b --></SCRIPT\n>';
    service.setPairJsonLd({
      canonical: CANONICAL,
      name: 'Pair',
      description: 'Pair.',
      homeLabel: 'Home',
      integrationsLabel: 'Integrations',
      context: pairProduct({ slug: 'evil', name }),
      other: pairProduct(),
    });

    const raw =
      doc.head.querySelector(`${LD_SELECTOR}[data-aeci-jsonld="pair"]`)?.textContent ?? '';
    expect(raw).not.toMatch(/[<>&]/);
    expect(raw).toContain('\\u0026');
    expect(JSON.parse(raw).about[0].name).toBe(name);
  });
});

// ── AECI-803 ────────────────────────────────────────────────────────────────
// `setEntityMeta` is the ONE canonical path that keeps a query param, and only
// `page`, so the paginated listings (`/products` and the four taxonomy browse
// routes) self-canonicalise instead of every page declaring itself a duplicate of
// page 1. Everything else it serves — detail, pair, taxonomy index — hands it a
// hardcoded query-free path, so the allowlist strip is indistinguishable from the
// full strip there. Spec: STAGE_1_PHASE_2_SPEC.md §9.1a.

describe('MetaService.setEntityMeta canonical (AECI-803)', () => {
  beforeEach(resetHead);

  const ORIGIN = 'https://www.aecintegrations.com';

  function canonicalOf(doc: Document): string | null {
    return doc.head.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null;
  }

  function ogUrlOf(doc: Document): string | null {
    return doc.head.querySelector('meta[property="og:url"]')?.getAttribute('content') ?? null;
  }

  it('keeps ?page= on a listing canonical, and og:url follows it', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'index',
      name: 'Products',
      description: 'The directory.',
      canonical: `${ORIGIN}/products?page=2`,
    });

    expect(canonicalOf(doc)).toBe(`${ORIGIN}/products?page=2`);
    // og:url must agree with the canonical or the two disagree about which URL
    // this document is.
    expect(ogUrlOf(doc)).toBe(`${ORIGIN}/products?page=2`);
  });

  it('strips facet params, keeping only page', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'category',
      name: 'Project Management',
      description: 'Tools.',
      canonical: `${ORIGIN}/categories/project-management?category_id=abc&page=2&sort=name`,
    });

    expect(canonicalOf(doc)).toBe(`${ORIGIN}/categories/project-management?page=2`);
  });

  it('strips a facet-only query back to the bare listing URL', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'index',
      name: 'Products',
      description: 'The directory.',
      canonical: `${ORIGIN}/products?category_id=abc`,
    });

    expect(canonicalOf(doc)).toBe(`${ORIGIN}/products`);
  });

  it('leaves a detail canonical untouched, fragment and tracking params included', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'product',
      name: 'Procore',
      description: 'Construction management.',
      canonical: `${ORIGIN}/products/procore?utm_source=email#reviews`,
    });

    expect(canonicalOf(doc)).toBe(`${ORIGIN}/products/procore`);
  });
});

// ── AECI-783 ────────────────────────────────────────────────────────────────
// Scrapers need an absolute og:image and reject SVG. Either fault previews a
// shared link with no image at all, so no page may emit one. This is the
// regression gate: every setter that writes the share image, every entity kind,
// and the inputs that used to slip through (no image, a relative uploaded logo,
// an SVG logo). Spec: STAGE_1_PHASE_2_SPEC.md §9.1.

describe('MetaService share image is absolute and never SVG (AECI-783)', () => {
  beforeEach(resetHead);

  const ORIGIN = 'https://www.aecintegrations.com';
  const KINDS = [
    'product',
    'vendor',
    'integration',
    'category',
    'audience',
    'phase',
    'trade',
    'index',
  ] as const;
  const IMAGES = [undefined, '/api/logos/abc123', 'https://cdn.example/logo.svg'] as const;

  function expectShareable(doc: Document): void {
    for (const selector of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
      const value = doc.head.querySelector(selector)?.getAttribute('content') ?? '';
      expect(value, selector).toMatch(/^https?:\/\//);
      expect(value.toLowerCase(), selector).not.toMatch(/\.svg(\?|$)/);
    }
  }

  for (const entity of KINDS) {
    it.each(IMAGES)(`setEntityMeta(${entity}) with ogImage %s`, (ogImage) => {
      const { service, doc } = setup();
      service.setEntityMeta({
        entity,
        name: 'Procore',
        description: 'Construction management.',
        canonical: `${ORIGIN}/products/procore`,
        ogImage,
      });
      expectShareable(doc);
    });
  }

  it('emits the absolute default card when an entity has no logo', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'product',
      name: 'Procore',
      description: 'Construction management.',
      canonical: `${ORIGIN}/products/procore`,
    });
    const value = doc.head.querySelector('meta[property="og:image"]')?.getAttribute('content');
    expect(value).toBe(`${ORIGIN}/branding/default-og.png`);
  });

  it('setHomeMeta', () => {
    const { service, doc } = setup();
    service.setHomeMeta({ canonical: `${ORIGIN}/` });
    expectShareable(doc);
  });

  it.each(IMAGES)('setStaticPageMeta with ogImage %s', (ogImage) => {
    const { service, doc } = setup();
    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About.',
      canonical: `${ORIGIN}/about`,
      ogImage,
      ogImageAlt: 'A card.',
    });
    expectShareable(doc);
  });

  it('drops the image-alt pair when an SVG card is swapped for the default', () => {
    const { service, doc } = setup();
    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About.',
      canonical: `${ORIGIN}/about`,
      ogImage: '/branding/card.svg',
      ogImageAlt: 'Describes the SVG, not the default card.',
    });
    expect(doc.head.querySelector('meta[property="og:image:alt"]')).toBeNull();
  });
});

describe('MetaService plan JSON-LD', () => {
  beforeEach(resetHead);

  const PLAN = buildManagedPlanJsonLd({
    canonical: 'https://aecintegrations.com/vendor-program',
    siteName: 'AEC Integrations',
    name: 'Managed plan',
    description: 'A paid subscription on one product.',
    monthlyName: 'Managed, monthly',
    annualName: 'Managed, yearly',
    unitText: 'product',
    monthlyCents: 2500,
    annualCents: 25000,
  });

  it('emits one plan block that survives after setStaticPageMeta', () => {
    const { service, doc } = setup();
    seedStaleLd(doc, 'product');

    service.setStaticPageMeta({
      title: 'Vendors',
      description: 'For vendors.',
      canonical: PLAN.url,
    });
    service.upsertJsonLdScript('plan', PLAN);
    service.upsertJsonLdScript('plan', PLAN);

    expect(ldKinds(doc)).toEqual(['plan']);
    const ld = JSON.parse(doc.head.querySelector(LD_SELECTOR)!.textContent!);
    expect(ld['@type']).toBe('Service');
    expect(ld.offers.map((o: { price: string }) => o.price)).toEqual(['25.00', '250.00']);
  });

  it('is cleared by the next page that takes the head', () => {
    const { service, doc } = setup();
    service.upsertJsonLdScript('plan', PLAN);

    service.setStaticPageMeta({
      title: 'About',
      description: 'About us.',
      canonical: 'https://aecintegrations.com/about',
    });

    expect(ldKinds(doc)).toEqual([]);
  });
});

// AECI-1055: every `setEntityMeta` title is fitted into the 60-character budget.
describe('MetaService.setEntityMeta title budget (AECI-1055)', () => {
  beforeEach(resetHead);

  function ogTitleOf(doc: Document): string | null {
    return doc.head.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? null;
  }

  it('keeps the brand suffix on a title that fits', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'product',
      name: 'Revit integrations',
      titleFallbacks: ['Revit'],
      description: null,
      canonical: 'https://www.aecintegrations.com/products/revit',
    });
    expect(doc.title).toBe('Revit integrations · AEC Integrations');
    expect(ogTitleOf(doc)).toBe(doc.title);
  });

  it('uses the first fallback that fits, and og:title follows it', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'integration',
      name: 'Arcoro Workforce Management and Procore Project Management integrations',
      titleFallbacks: [
        'Arcoro Workforce Management + Procore Project Management integration',
        'Arcoro Workforce Management + Procore Project Management',
      ],
      description: null,
      canonical: 'https://www.aecintegrations.com/products/arcoro/integrations/procore',
    });
    expect(doc.title).toBe('Arcoro Workforce Management + Procore Project Management');
    expect(ogTitleOf(doc)).toBe(doc.title);
  });

  it('degrades a long browse title to the bare term', () => {
    const { service, doc } = setup();
    // 56 characters: fits bare, but not with the " tools" infix.
    const term = 'Construction Management, Project Controls, Field Reports';
    expect(`${term} tools`.length).toBeGreaterThan(60);
    service.setEntityMeta({
      entity: 'category',
      name: term,
      description: null,
      canonical: 'https://www.aecintegrations.com/categories/long',
    });
    expect(doc.title).toBe(term);
  });

  it('keeps the home title inside the budget and carrying the brand', () => {
    const { service, doc } = setup();
    service.setHomeMeta({ canonical: 'https://www.aecintegrations.com/' });
    expect(doc.title.length).toBeLessThanOrEqual(60);
    expect(doc.title).toContain('AEC Integrations');
  });
});

describe('MetaService.setListingCanonical (AECI-1904)', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    for (const el of document.head.querySelectorAll(
      'meta[name="description"], link[rel="canonical"], meta[property="og:url"]',
    )) {
      el.remove();
    }
  });

  it('moves the canonical and og:url, keeps only page, and leaves the other tags', () => {
    const { service, doc } = setup();
    service.setEntityMeta({
      entity: 'index',
      name: 'Products',
      description: 'Every product.',
      canonical: 'https://www.aecintegrations.com/products?page=2',
    });

    service.setListingCanonical('https://www.aecintegrations.com/products?page=3&sort=name');

    expect(doc.head.querySelectorAll('link[rel="canonical"]')).toHaveLength(1);
    expect(doc.head.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(
      'https://www.aecintegrations.com/products?page=3',
    );
    expect(doc.head.querySelector('meta[property="og:url"]')?.getAttribute('content')).toBe(
      'https://www.aecintegrations.com/products?page=3',
    );
    expect(doc.head.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
      'Every product.',
    );
  });
});

describe('MetaService Markdown alternate link (AECI-1433)', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    for (const el of document.head.querySelectorAll(
      'link[rel="canonical"], link[rel="alternate"]',
    )) {
      el.remove();
    }
  });

  const alternate = (doc: Document): string | null =>
    doc.head.querySelector('link[rel="alternate"][type="text/markdown"]')?.getAttribute('href') ??
    null;

  it('names the page copy beside the canonical', () => {
    const { service, doc } = setup();
    service.setStaticPageMeta({
      title: 'About · AEC Integrations',
      description: 'About.',
      canonical: 'https://www.aecintegrations.com/about',
    });
    expect(alternate(doc)).toBe('https://www.aecintegrations.com/about.md');
  });

  it('names /index.md for the home page', () => {
    const { service, doc } = setup();
    service.setHomeMeta({ canonical: 'https://www.aecintegrations.com/' });
    expect(alternate(doc)).toBe('https://www.aecintegrations.com/index.md');
  });

  it('removes the link on a page with no copy, and on a not-found page', () => {
    const { service, doc } = setup();
    service.setHomeMeta({ canonical: 'https://www.aecintegrations.com/' });
    service.setStaticPageMeta({
      title: 'Unsubscribe · AEC Integrations',
      description: 'Unsubscribe.',
      canonical: 'https://www.aecintegrations.com/unsubscribe',
      noindex: true,
    });
    expect(alternate(doc)).toBeNull();

    service.setHomeMeta({ canonical: 'https://www.aecintegrations.com/' });
    service.setNotFoundMeta({
      kind: 'product',
      slug: 'missing',
      canonical: 'https://www.aecintegrations.com/products/missing',
    });
    expect(alternate(doc)).toBeNull();
  });
});
