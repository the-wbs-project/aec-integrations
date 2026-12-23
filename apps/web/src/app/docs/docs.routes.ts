/**
 * `/docs` child routes (AECI-1104, AECI-1248), lazy-loaded from `app.routes.ts`
 * so the Markdown only ships on docs routes (`STAGE_2_PRODUCT_DOCS_SPEC.md` §2).
 *
 * `/docs` is a **layout route** (AECI-1259), like `/admin`: one `''` parent
 * renders `DocsShellComponent` (the sidebar, the top bar and a
 * `<router-outlet>`), and the home, the section indexes and the articles are its
 * children. The parent adds no path segment, so every URL is unchanged.
 *
 * Every route is explicit and generated from the manifest (`docs-content.ts`),
 * rather than a `:section` / `:slug` param: an unknown `/docs/...` path matches
 * nothing here and falls through to the app's `**` 404, the same reason
 * `/legal/*` is explicit.
 *
 *   - `''`                    the docs home
 *   - `<section>`             the section index, for each section that has one
 *   - `<section>/<slug>`      each article
 *   - `<section>/<slug>/v<x>` each recorded version of a versioned page
 *                             (`DOCS_PAGE_VERSIONS`: Plans, AECI-1619; How
 *                             ranking works, AECI-1621), one explicit route
 *                             per known version, no param
 *
 * `<section>` is the section id. A single-page section (`faq`) has no index: its
 * one page takes the `<section>` path. A section with no pages gets no route at
 * all.
 *
 * The table is built from the full manifest. A page that needs a feature (frontmatter
 * `needs`, AECI-2661) matches only on a tier that has it on, so elsewhere its URL falls
 * through to the same 404 as an unknown page.
 */
import { inject } from '@angular/core';
import type { CanMatchFn, Routes } from '@angular/router';

import { DOCS_SECTIONS, type DocsPage, getDocsPageByPath } from './docs-content';
import { DOCS_MANIFEST } from './docs-manifest';
import { DOCS_ARCHIVES } from './docs-page-versions';
import { DocsShellComponent } from './docs-shell';

const loadPage = () => import('./docs-page').then((m) => m.DocsPageComponent);

/** A `canMatch` for a page that needs a feature. Nothing for any other page. */
function onlyWhereShown(page: DocsPage): { canMatch?: CanMatchFn[] } {
  if (page.needs === undefined) return {};
  return { canMatch: [() => getDocsPageByPath(page.path, inject(DOCS_MANIFEST)) !== undefined] };
}

/** The shell's children: the home, each section index and each article. */
export const DOCS_CHILD_ROUTES: Routes = [
  {
    path: '',
    pathMatch: 'full',
    loadComponent: () => import('./docs-home').then((m) => m.DocsHomeComponent),
  },
  ...DOCS_SECTIONS.flatMap((section): Routes => {
    if (section.singlePage) {
      const [page] = section.pages;
      return [
        {
          path: section.id,
          loadComponent: loadPage,
          data: { section: section.id, slug: page.slug },
        },
      ];
    }
    const index: Routes = section.hasIndex
      ? [
          {
            path: section.id,
            loadComponent: () => import('./docs-section').then((m) => m.DocsSectionComponent),
            data: { section: section.id },
          },
        ]
      : [];
    return [
      ...index,
      ...section.pages.map((page) => ({
        path: `${section.id}/${page.slug}`,
        ...onlyWhereShown(page),
        loadComponent: loadPage,
        data: { section: section.id, slug: page.slug },
      })),
    ];
  }),
  ...DOCS_ARCHIVES.map(({ page, version, path }) => ({
    path: path.slice('/docs/'.length),
    loadComponent: () => import('./docs-archive-page').then((m) => m.DocsArchivePageComponent),
    data: { page, version },
  })),
];

/**
 * The shell has no `pathMatch`, so an unknown `/docs/...` path matches no child,
 * the router backs out of the shell, and the app's `**` 404 takes it.
 */
export const DOCS_ROUTES: Routes = [
  { path: '', component: DocsShellComponent, children: DOCS_CHILD_ROUTES },
];
