/**
 * Docs home (`/docs`, AECI-1248, AECI-1259; `docs/STAGE_2_PRODUCT_DOCS_SPEC.md`
 * §3, §5). Renders inside `DocsShellComponent`, which owns the sidebar and the
 * top bar.
 *
 * Anchor site: **Devin (DeepWiki)**, Mobbin screen c3936cdb: the same quiet
 * column as an article. A small Source Serif `h1` "Help center" and a one-line
 * intro, then two plain divided lists, no cards. First the **audience split**,
 * which sends a reader or a reviewer to the sections written for them. Then
 * "All sections", each with its summary and page links. Built entirely from
 * the manifest (`docs-content.ts`), so an empty section shows nowhere and an
 * audience with no non-empty section drops out of the split.
 *
 * **General guide only (AECI-1265, AECI-1271).** The home lists the General
 * guide's sections, never the vendor guide. Vendors reach theirs through the
 * shell's guide toggle ("For vendors"), which also holds the claiming pages.
 *
 * Static, SSR-safe, edge-cached on the static-page TTL, and indexable (`/docs`
 * is in `sitemap.xml`). Light theme only.
 */
import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { canonicalUrl } from '../core/canonical';
import { MetaService } from '../core/meta.service';
import {
  type DocsAudience,
  type DocsPage,
  type DocsSection,
  docsSectionsInGuide,
} from './docs-content';
import { pathForcesNoindex } from './docs-indexing';
import { DOCS_MANIFEST } from './docs-manifest';

interface AudienceGroup {
  readonly audience: DocsAudience;
  readonly heading: string;
  readonly summary: string;
  readonly sections: readonly DocsSection[];
}

const AUDIENCES: readonly Omit<AudienceGroup, 'sections'>[] = [
  {
    audience: 'reader',
    heading: $localize`:@@app.docs.home.audience.reader:Choosing integrations`,
    summary: $localize`:@@app.docs.home.audience.reader.summary:For firms reading the directory: how listings work and how ranking is decided.`,
  },
  {
    audience: 'reviewer',
    heading: $localize`:@@app.docs.home.audience.reviewer:Reviewing and requesting`,
    summary: $localize`:@@app.docs.home.audience.reviewer.summary:For practitioners: write a review, request an integration, or correct a listing.`,
  },
];

@Component({
  selector: 'app-docs-home',
  imports: [RouterLink],
  template: `
    <!-- AECI-987: the index takes the docs content column. Measure lives on the
         intro and the summaries. From lg both lists run two columns. -->
    <div class="px-4 pt-8 pb-16 md:px-6 lg:px-8 lg:pt-12" data-testid="page-canvas">
      <div class="mx-auto max-w-6xl">
        <header class="max-w-measure">
          <h1 class="aec-docs-title text-(--text-primary)" i18n="@@app.docs.home.heading">
            Help center
          </h1>
          <p class="mt-2 leading-relaxed text-(--text-secondary)" i18n="@@app.docs.home.intro">
            How AEC Integrations works, and how to get things done on it. Pick the guide written for
            you, or browse every section below.
          </p>
        </header>

        <section class="mt-8" aria-labelledby="docs-audience-heading">
          <h2 id="docs-audience-heading" class="sr-only" i18n="@@app.docs.home.audience.heading">
            Guides by role
          </h2>
          <ul
            class="grid border-t border-(--border-default) lg:grid-cols-2 lg:gap-x-12"
            data-testid="docs-audiences"
          >
            @for (group of audiences; track group.audience) {
              <li
                class="border-b border-(--border-default) py-4"
                [attr.data-audience]="group.audience"
              >
                <h3 class="aec-docs-subhead text-(--text-primary)">{{ group.heading }}</h3>
                <p class="mt-1 max-w-[36rem] text-t-14 leading-relaxed text-(--text-secondary)">
                  {{ group.summary }}
                </p>
                <ul class="mt-1 flex flex-wrap gap-x-6 text-t-14">
                  @for (section of group.sections; track section.id) {
                    <li>
                      <a
                        [routerLink]="section.path"
                        class="inline-flex min-h-11 items-center rounded-mark font-semibold text-(--accent-primary) underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
                        >{{ section.label }}</a
                      >
                    </li>
                  }
                </ul>
              </li>
            }
          </ul>
        </section>

        <section class="mt-12" aria-labelledby="docs-sections-heading">
          <h2
            id="docs-sections-heading"
            class="aec-overline text-(--text-secondary)"
            i18n="@@app.docs.home.sections.heading"
          >
            All sections
          </h2>
          <div
            class="mt-3 grid border-t border-(--border-default) lg:grid-cols-2 lg:gap-x-12"
            data-testid="docs-all-sections"
          >
            @for (entry of allSections; track entry.section.id) {
              @let section = entry.section;
              <div class="border-b border-(--border-default) py-4" [attr.data-section]="section.id">
                <h3 class="aec-docs-subhead">
                  <a
                    [routerLink]="section.path"
                    class="inline-flex min-h-11 items-center rounded-mark text-(--text-primary) underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
                    >{{ section.label }}</a
                  >
                </h3>
                <p class="mt-1 max-w-[36rem] text-t-14 leading-relaxed text-(--text-secondary)">
                  {{ section.summary }}
                </p>
                @if (!section.singlePage) {
                  <ul class="mt-1 text-t-14">
                    @for (page of entry.pages; track page.slug) {
                      <li>
                        <a
                          [routerLink]="page.path"
                          class="inline-flex min-h-11 items-center rounded-mark text-(--accent-primary) underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
                          >{{ page.title }}</a
                        >
                      </li>
                    }
                  </ul>
                }
              </div>
            }
          </div>
        </section>
      </div>
    </div>
  `,
})
export class DocsHomeComponent {
  private readonly meta = inject(MetaService);

  /** The help center's sections. The vendor guide is never listed here. */
  protected readonly sections = docsSectionsInGuide('help', inject(DOCS_MANIFEST));
  /** The audience split, minus any audience with no non-empty section. */
  protected readonly audiences: readonly AudienceGroup[] = AUDIENCES.map((group) => ({
    ...group,
    sections: this.sections.filter((section) => section.audience === group.audience),
  })).filter((group) => group.sections.length > 0);

  /** "All sections", each with the pages it lists. */
  protected readonly allSections: readonly {
    readonly section: DocsSection;
    readonly pages: readonly DocsPage[];
  }[] = this.sections.map((section) => ({ section, pages: section.pages }));

  constructor() {
    this.meta.setStaticPageMeta({
      title: $localize`:@@meta.docsHomeTitle:Help center · AEC Integrations`,
      description: $localize`:@@meta.docsHomeDescription:Guides to AEC Integrations for readers and reviewers: how the directory works, how ranking is decided, how to write a review, and how to request a correction.`,
      canonical: canonicalUrl('/docs'),
      noindex: pathForcesNoindex('/docs'),
    });
  }
}
