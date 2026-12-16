/**
 * The How ranking works page's versions (AECI-1621, counsel Q23). The Terms of
 * Service and the Vendor Terms link `/docs/trust/how-ranking-works`, so a change
 * to it is a dated version with an archive, like the Plans page (AECI-1619).
 *
 * Web-only, unlike Plans: no acceptance stores this page's version, so it has no
 * hash and no constant in `@aeci/shared`. `.md`-free, so the routes and the
 * noindex list can read it without pulling Markdown into their bundles.
 *
 * Each version has a file, `src/content/docs/trust/versions/how-ranking-works/v<version>.md`:
 * the live page's body with its `## Versions` section left out, under a
 * `title` / `version` / `recorded_on` frontmatter. The page is plain Markdown,
 * so the file is a copy, not a rendered snapshot. `ranking-page-versions.spec.ts`
 * fails when the live page and the current version's file differ. Every version,
 * the current one included, is served at `/docs/trust/how-ranking-works/v<version>`.
 */

/** The live ranking page. */
export const RANKING_PAGE_PATH = '/docs/trust/how-ranking-works';

/** The version the live page shows. The last of `RANKING_PAGE_KNOWN_VERSIONS`. */
export const RANKING_PAGE_CURRENT_VERSION = '1.5';

/** Every recorded version, oldest first. */
export const RANKING_PAGE_KNOWN_VERSIONS: readonly string[] = [
  '1.0',
  '1.1',
  '1.2',
  '1.3',
  '1.4',
  '1.5',
];

/**
 * The day each version was recorded, as its file's `recorded_on` and the live
 * page's `## Versions` line print it. A pre-formatted display string, like the
 * Plans dates, so SSR and the browser render the same bytes.
 */
export const RANKING_PAGE_RECORDED_ON: Readonly<Record<string, string>> = {
  '1.0': 'November 16, 2026',
  '1.1': 'November 18, 2026',
  // AECI-1894: Chris set 1.2's recorded date to November 30, 2026 on 2026-11-28, the day
  // the redesign was promoted to production. 1.3 superseded it, and Chris approved
  // freezing its file on 2026-12-03 (AECI-2346).
  '1.2': 'November 30, 2026',
  // AECI-2346: the "Through {platform}" group, "Products on {product}" and the "Data it
  // holds" list (STAGE_1_5_SPEC.md section 14.14). A new version, not a fold into 1.2,
  // because 1.2 reached production on its recorded date. The date is meant to be the epic
  // batch's merge to main. If that day moves, change it in four places together: this
  // entry, the live page's frontmatter `last_updated` and its `## Versions` line
  // (docs/trust/how-ranking-works.md), and the archive copy's `recorded_on`
  // (docs/trust/versions/how-ranking-works/v1.3.md). AECI-2382: Chris ruled on 2026-12-04,
  // the day 1.3 went live, that "Extensions built within" becomes "Products built within"
  // in 1.3 in place, with no 1.4 and the same date (content/legal/README.md).
  '1.3': 'December 4, 2026',
  // AECI-2407: the connector-delivered pairs inside the "Through {platform}" group, as
  // "Via {connector}" groups after its other rows (STAGE_1_5_SPEC.md section 14.10). A new
  // version, because 1.3 went live on its recorded date. The date is meant to be the day
  // AECI-2407 merges to main. If that day moves, change it in four places together: this
  // entry, the live page's frontmatter `last_updated` and its `## Versions` line
  // (docs/trust/how-ranking-works.md), and the archive copy's `recorded_on`
  // (docs/trust/versions/how-ranking-works/v1.4.md).
  '1.4': 'December 7, 2026',
  // AECI-2433: the help center audit of 2026-12-07. Chris ruled option B that day: the
  // taxonomy index's Products sort drops its integration-count tie-break. 1.5 records
  // that, names the lists earlier versions left out, corrects which listings come last, and says
  // payment never changes a product's or a vendor's place in the order of any list.
  '1.5': 'December 8, 2026',
};

/** One version's archive page: `/docs/trust/how-ranking-works/v<version>`. */
export function rankingArchivePath(version: string): string {
  return `${RANKING_PAGE_PATH}/v${version}`;
}

/** Every known version's archive path, oldest first. All are noindex. */
export const RANKING_ARCHIVE_PATHS: readonly string[] = RANKING_PAGE_KNOWN_VERSIONS.map((version) =>
  rankingArchivePath(version),
);
