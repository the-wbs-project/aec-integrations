/**
 * AECI-1259, AECI-1271 — the help-center shell (`/docs` layout route): the
 * guide toggle, the sidebar tree, `aria-current`, the top bar, the small-screen
 * menu toggle, and the "On this page" rail it hosts on an article.
 *
 * `*.component.spec.ts` because the manifest imports `.md` files (see
 * `docs-page.component.spec.ts`). Rendered through the real `DOCS_ROUTES`, so
 * the layout route and its children are what is under test.
 */
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { MY_STACK_ON } from '../account/stack/my-stack-flag';
import {
  DOCS_SECTIONS,
  type DocsSectionId,
  type DocsSectionMeta,
  buildDocsManifest,
  docsSectionsInGuide,
  getDocsPage,
} from './docs-content';
import { locate, sidebarTree } from './docs-shell';
import { DOCS_ROUTES } from './docs.routes';

const ARTICLE = '/docs/trust/how-ranking-works';

async function renderAt(
  url: string,
): Promise<{ host: HTMLElement; harness: RouterTestingHarness }> {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    // Every feature on, to match the full manifest below (AECI-2661).
    providers: [
      provideRouter([{ path: 'docs', children: DOCS_ROUTES }]),
      { provide: MY_STACK_ON, useValue: true },
    ],
  });
  const harness = await RouterTestingHarness.create(url);
  await harness.fixture.whenStable();
  harness.fixture.detectChanges();
  return { host: harness.fixture.nativeElement as HTMLElement, harness };
}

function tree(host: HTMLElement, name = 'Help center'): HTMLElement {
  return host.querySelector(`nav[aria-label="${name}"]`)!;
}

function current(host: HTMLElement, name = 'Help center'): string[] {
  return Array.from(tree(host, name).querySelectorAll('a[aria-current="page"]')).map(
    (a) => a.getAttribute('href') ?? '',
  );
}

/** The guide toggle's links, as [label, href, aria-current]. */
function guides(host: HTMLElement): (readonly [string, string | null, string | null])[] {
  return Array.from(host.querySelectorAll('nav[aria-label="Guides"] a')).map(
    (a) =>
      [
        a.textContent?.trim() ?? '',
        a.getAttribute('href'),
        a.getAttribute('aria-current'),
      ] as const,
  );
}

function crumbs(host: HTMLElement): (readonly [string, string | null])[] {
  return Array.from(host.querySelectorAll('nav[aria-label="Breadcrumb"] li')).map((li) => {
    const link = li.querySelector('a');
    const label = (link ?? li.querySelector('[aria-current="page"]'))?.textContent?.trim() ?? '';
    return [label, link ? link.getAttribute('href') : null] as const;
  });
}

describe('DocsShellComponent', () => {
  beforeEach(() => {
    document.head.querySelector('meta[name="robots"]')?.remove();
  });

  // The tree must list exactly what the manifest shows, so a new page or an
  // emptied section changes the sidebar with no template edit.
  it('lists Help center, then every help-center section in manifest order with its pages', async () => {
    const { host } = await renderAt(ARTICLE);
    const help = docsSectionsInGuide('help');
    const top = Array.from(tree(host).querySelectorAll(':scope > ul > li > a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(top).toEqual(['/docs', ...help.map((section) => section.path)]);
    for (const { section, children } of sidebarTree('help')) {
      const item = tree(host).querySelector(`li[data-section="${section.id}"]`)!;
      const links = Array.from(item.querySelectorAll(':scope > ul a')).map((a) => [
        a.textContent?.trim(),
        a.getAttribute('href'),
      ]);
      expect(links, section.id).toEqual(children.map((page) => [page.title, page.path]));
    }
    // An empty section shows nowhere.
    expect(tree(host).querySelector('a[href^="/docs/faq"]')).toBeNull();
  });

  // AECI-1271: the toggle tops the sidebar on every docs page, both guides
  // always, the current one marked from the URL alone.
  it('marks General on the home, a General page and a General section index', async () => {
    for (const url of ['/docs', ARTICLE, '/docs/trust']) {
      const { host } = await renderAt(url);
      expect(guides(host), url).toEqual([
        ['General', '/docs', 'true'],
        ['For vendors', '/docs/vendors', null],
      ]);
    }
  });

  it('marks For vendors on the vendor guide landing and its pages', async () => {
    for (const url of ['/docs/vendors', '/docs/vendors/overview', '/docs/vendors/plans']) {
      const { host } = await renderAt(url);
      expect(guides(host), url).toEqual([
        ['General', '/docs', null],
        ['For vendors', '/docs/vendors', 'true'],
      ]);
      expect(host.querySelectorAll('nav[aria-label="Guides"] [aria-current]').length, url).toBe(1);
    }
  });

  it('puts the toggle first in the panel, outside the tree, with no back link', async () => {
    const { host } = await renderAt('/docs/vendors/plans');
    const panel = host.querySelector('#docs-nav-panel')!;
    const navs = Array.from(panel.querySelectorAll('nav')).map((nav) =>
      nav.getAttribute('aria-label'),
    );
    expect(navs).toEqual(['Guides', 'Vendor guide']);
    expect(panel.textContent).not.toContain('Back to the help center');
  });

  // AECI-1271: the General tree holds nothing from the vendor guide.
  it('keeps the vendor guide out of the General tree', async () => {
    const { host } = await renderAt(ARTICLE);
    expect(tree(host).querySelector('li[data-section="vendors"]')).toBeNull();
    expect(tree(host).querySelector('a[href^="/docs/vendors"]')).toBeNull();
    expect(host.querySelector('nav[aria-label="Vendor guide"]')).toBeNull();
  });

  // AECI-1265: on a vendor guide page the sidebar is the vendor guide's own tree.
  it('shows the vendor guide tree on a vendor guide page', async () => {
    const { host } = await renderAt('/docs/vendors/plans');
    expect(host.querySelector('nav[aria-label="Help center"]')).toBeNull();
    const nav = tree(host, 'Vendor guide');
    const top = Array.from(nav.querySelectorAll(':scope > ul > li > a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(top).toEqual(['/docs/vendors']);
    const guide = DOCS_SECTIONS.find((section) => section.id === 'vendors')!;
    const pages = Array.from(nav.querySelectorAll('li[data-section="vendors"] > ul a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(pages).toEqual(guide.pages.map((page) => page.path));
    // AECI-1271: overview and claiming open the guide.
    expect(pages.slice(0, 2)).toEqual([
      '/docs/vendors/overview',
      '/docs/vendors/claiming-your-listing',
    ]);
    expect(current(host, 'Vendor guide')).toEqual(['/docs/vendors/plans']);
    // The landing page and the moved overview use the same tree.
    const landing = (await renderAt('/docs/vendors')).host;
    expect(current(landing, 'Vendor guide')).toEqual(['/docs/vendors']);
    const overview = (await renderAt('/docs/vendors/overview')).host;
    expect(current(overview, 'Vendor guide')).toEqual(['/docs/vendors/overview']);
  });

  // Exact matching: a page marks itself only, never its section or the home.
  it('marks only the current article with aria-current="page"', async () => {
    const { host } = await renderAt(ARTICLE);
    expect(current(host)).toEqual([ARTICLE]);
  });

  // The section's own item is current on its index page, and no page under it.
  it('marks the section item on a section index', async () => {
    const { host } = await renderAt('/docs/trust');
    expect(current(host)).toEqual(['/docs/trust']);
  });

  it('marks Help center on the docs home', async () => {
    const { host } = await renderAt('/docs');
    expect(current(host)).toEqual(['/docs']);
  });

  // The trail is ancestors as links, then the current place as text.
  it('derives the top-bar breadcrumb from the URL', async () => {
    expect(crumbs((await renderAt('/docs')).host)).toEqual([['Help center', null]]);
    expect(crumbs((await renderAt('/docs/trust')).host)).toEqual([
      ['Help center', '/docs'],
      ['Trust and ranking', null],
    ]);
    // An article stops at its section, as DeepWiki's does; the h1 names the page.
    expect(crumbs((await renderAt(ARTICLE)).host)).toEqual([
      ['Help center', '/docs'],
      ['Trust and ranking', '/docs/trust'],
    ]);
    // AECI-1271: the vendor guide's trail starts at the vendor guide.
    expect(crumbs((await renderAt('/docs/vendors/plans')).host)).toEqual([
      ['Vendor guide', '/docs/vendors'],
    ]);
    expect(crumbs((await renderAt('/docs/vendors')).host)).toEqual([['Vendor guide', null]]);
    expect(crumbs((await renderAt('/docs/vendors/overview')).host)).toEqual([
      ['Vendor guide', '/docs/vendors'],
    ]);
    expect(crumbs((await renderAt('/docs/vendors/claiming-your-listing')).host)).toEqual([
      ['Vendor guide', '/docs/vendors'],
    ]);
  });

  // "Last updated" belongs to an article; the home and indexes have no date.
  it('shows the article date in the top bar, and none on an index', async () => {
    const page = getDocsPage('trust', 'how-ranking-works')!;
    const article = (await renderAt(ARTICLE)).host;
    expect(article.querySelector('#docs-nav-panel')?.previousElementSibling?.textContent).toContain(
      `Last updated ${page.lastUpdated}`,
    );
    const index = (await renderAt('/docs/trust')).host;
    expect(index.textContent).not.toContain('Last updated');
  });

  // Below lg the tree is a panel: closed in the SSR HTML, opened by the button,
  // closed again by any navigation.
  it('toggles the small-screen panel and closes it on navigation', async () => {
    const { host, harness } = await renderAt(ARTICLE);
    const button = host.querySelector<HTMLButtonElement>('button[aria-controls="docs-nav-panel"]')!;
    const panel = host.querySelector('#docs-nav-panel')!;
    expect(button.getAttribute('aria-label')).toBe('Docs menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(panel.classList).toContain('hidden');

    button.click();
    harness.fixture.detectChanges();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(panel.classList).not.toContain('hidden');

    await TestBed.inject(Router).navigateByUrl('/docs/trust/agreement-states');
    await harness.fixture.whenStable();
    harness.fixture.detectChanges();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(panel.classList).toContain('hidden');
  });

  // AECI-1803: every sidebar control is a 44px target on the shared radius and
  // weights 400 and 600 only (DESIGN.md §3), and the menu glyph is the registry's.
  it('gives every tree and guide link a 44px target, 400 and 600 weights only', async () => {
    const { host } = await renderAt(ARTICLE);
    const links = [
      ...Array.from(tree(host).querySelectorAll('a')),
      ...Array.from(host.querySelectorAll('nav[aria-label="Guides"] a')),
    ];
    expect(links.length).toBeGreaterThan(5);
    for (const link of links) {
      expect(link.classList, link.textContent ?? '').toContain('min-h-11');
      expect(link.className).not.toMatch(/font-medium|rounded-md|outline-2/);
    }
    expect(tree(host).querySelector('a[aria-current="page"]')?.classList).toContain('rounded-mark');
    // The fill marks the current page alone: a hover fill would match it.
    for (const link of Array.from(tree(host).querySelectorAll('a'))) {
      expect(link.className).not.toContain('hover:bg-');
    }
    const button = host.querySelector('button[aria-controls="docs-nav-panel"]')!;
    expect(button.querySelector('aec-icon')?.getAttribute('name')).toBe('panel-left');
  });

  // Escape is the expected way out of an open disclosure, and focus goes back.
  it('closes the panel on Escape and returns focus to the button', async () => {
    const { host, harness } = await renderAt(ARTICLE);
    const button = host.querySelector<HTMLButtonElement>('button[aria-controls="docs-nav-panel"]')!;
    button.click();
    harness.fixture.detectChanges();
    const link = tree(host).querySelector<HTMLAnchorElement>('a')!;
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    harness.fixture.detectChanges();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button);
  });

  // The rail is real links named by the headings, pointing at ids that exist.
  it('renders the On this page rail from the article h2s, without Related', async () => {
    const { host } = await renderAt(ARTICLE);
    const page = getDocsPage('trust', 'how-ranking-works')!;
    const rail = host.querySelector('nav[aria-label="On this page"]')!;
    const links = Array.from(rail.querySelectorAll('a'));
    expect(links.map((a) => [a.textContent?.trim(), a.getAttribute('href')])).toEqual(
      page.headings.map((h) => [h.text, `${ARTICLE}#${h.id}`]),
    );
    expect(links.map((a) => a.textContent?.trim())).not.toContain('Related');
    for (const h of page.headings) {
      expect(host.querySelector(`h2[id="${h.id}"]`)?.textContent?.trim(), h.id).toBe(h.text);
    }
    // The dashes are decoration; the link text carries the name.
    for (const a of links) {
      expect(a.querySelector('.aec-docs-toc-dash')?.getAttribute('aria-hidden')).toBe('true');
    }
    // SSR-neutral start: the first heading is current until the browser scrolls.
    expect(links.map((a) => a.getAttribute('aria-current'))).toEqual([
      'location',
      ...links.slice(1).map(() => null),
    ]);
  });

  // A duplicate id breaks fragment links and aria references alike.
  it('renders no duplicate id anywhere on an article', async () => {
    for (const url of [ARTICLE, '/docs/vendors/owning-an-integration', '/docs']) {
      const { host } = await renderAt(url);
      const ids = Array.from(host.querySelectorAll('[id]')).map((el) => el.id);
      expect(new Set(ids).size, url).toBe(ids.length);
    }
  });

  // The page of a single-page section IS the section, so its crumb is current.
  // No such section is visible today, so a fixture manifest reaches the branch.
  it('makes a single-page section the current crumb on its one page', () => {
    const meta = Object.fromEntries(
      DOCS_SECTIONS.map((section) => [
        section.id,
        { label: section.id, summary: 's', audience: section.audience, order: section.order },
      ]),
    ) as Record<DocsSectionId, DocsSectionMeta>;
    meta.faq = { label: 'FAQ', summary: 's', audience: 'reader', order: 9, singlePage: true };
    const source = [
      '---',
      'title: Common questions',
      'description: d',
      'section: faq',
      'order: 1',
      'last_updated: October 9, 2026',
      '---',
      '',
      '## Related',
      '',
    ].join('\n');
    const { sections } = buildDocsManifest(meta, { faq: [{ slug: 'faq', source }] });
    const located = locate('/docs/faq', sections);
    expect(located.crumbs).toEqual([{ label: 'Help center', path: '/docs' }, { label: 'FAQ' }]);
    expect(located.page?.lastUpdated).toBe('October 9, 2026');
    // An unknown path falls back to the home crumb rather than throwing.
    expect(locate('/docs/nope', sections).crumbs).toEqual([{ label: 'Help center' }]);
  });
});

// AECI-1777: the top-bar trail on the shared breadcrumb. An article's trail ends on its
// section link, so no item is current. A section or home page ends on text that is.
describe('DocsShellComponent breadcrumb (AECI-1777)', () => {
  const items = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('nav[aria-label="Breadcrumb"] li')).map((li) => ({
      label: (
        li.querySelector('a') ?? li.querySelector('span:not([aria-hidden])')
      )?.textContent?.trim(),
      href: li.querySelector('a')?.getAttribute('href') ?? null,
      current: li.querySelector('[aria-current="page"]') !== null,
    }));

  it('ends an article on its section link, with no current item', async () => {
    const { host } = await renderAt(ARTICLE);
    expect(items(host)).toEqual([
      { label: 'Help center', href: '/docs', current: false },
      { label: 'Trust and ranking', href: '/docs/trust', current: false },
    ]);
  });

  it('ends a section page on the current text', async () => {
    const { host } = await renderAt('/docs/trust');
    expect(items(host)).toEqual([
      { label: 'Help center', href: '/docs', current: false },
      { label: 'Trust and ranking', href: null, current: true },
    ]);
  });

  it('draws the separator as an aria-hidden ›, never a slash', async () => {
    const { host } = await renderAt(ARTICLE);
    const seps = Array.from(
      host.querySelectorAll('nav[aria-label="Breadcrumb"] [aria-hidden="true"]'),
    );
    expect(seps.map((s) => s.textContent)).toEqual(['›']);
  });
});
