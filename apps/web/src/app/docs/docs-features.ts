/**
 * Docs content that follows a tier's feature switch (AECI-2661,
 * `docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §4 "A page can wait for a feature").
 *
 * The help pages are inlined at build time, and one build serves every tier. A feature
 * such as My stack is on in some tiers and off in others, and a public help page must not
 * describe what its own tier does not show. So the Markdown says what needs the feature,
 * and `docsManifestFor` (`docs-content.ts`) leaves it out where the feature is off:
 *
 *   - a whole page: frontmatter `needs: my-stack`;
 *   - a passage: the lines between `<!-- docs:if my-stack -->` and `<!-- docs:endif -->`,
 *     each comment alone on its line. It can hold paragraphs, list items or one sentence
 *     of a paragraph. Passages do not nest, and there is no "else".
 *
 * The passage is cut from the Markdown before it is parsed, so nothing of it reaches the
 * HTML, the headings, the links or the search records. An unknown feature or an unbalanced
 * directive throws when the manifest is built, so a typo cannot publish a passage.
 *
 * Pure, with no `.md` import, so plain Vitest covers it (`docs-features.spec.ts`).
 */

/** The features a page or passage can need. Each is a per-tier switch. */
export const DOCS_FEATURES = ['my-stack'] as const;

export type DocsFeature = (typeof DOCS_FEATURES)[number];

function asFeature(name: string, where: string): DocsFeature {
  const feature = DOCS_FEATURES.find((known) => known === name);
  if (!feature) {
    throw new Error(
      `Docs page "${where}" needs an unknown feature "${name}". Known: ${DOCS_FEATURES.join(', ')}`,
    );
  }
  return feature;
}

/** The frontmatter `needs` value, checked. */
export function parseDocsNeeds(value: string | undefined, where: string): DocsFeature | undefined {
  return value === undefined ? undefined : asFeature(value, where);
}

const IF_LINE = /^\s*<!--\s*docs:if\s+(\S+)\s*-->\s*$/;
const ENDIF_LINE = /^\s*<!--\s*docs:endif\s*-->\s*$/;
/** Any other spelling of the two directives, such as one sharing its line with text. */
const STRAY = /<!--\s*docs:(?:if|endif|else)\b/;

/** The body with each directive line removed, and each passage whose feature is off. */
export function applyDocsFeatures(
  body: string,
  features: readonly DocsFeature[],
  where: string,
): string {
  if (!STRAY.test(body)) return body;
  const kept: string[] = [];
  let open: DocsFeature | undefined;
  for (const line of body.split('\n')) {
    const name = IF_LINE.exec(line)?.[1];
    if (name !== undefined) {
      if (open) throw new Error(`Docs page "${where}" nests one docs:if inside another`);
      open = asFeature(name, where);
    } else if (ENDIF_LINE.test(line)) {
      if (!open) throw new Error(`Docs page "${where}" has a docs:endif with no docs:if`);
      open = undefined;
    } else if (STRAY.test(line)) {
      throw new Error(`Docs page "${where}" has a malformed docs:if or docs:endif: "${line}"`);
    } else if (!open || features.includes(open)) {
      kept.push(line);
    }
  }
  if (open) throw new Error(`Docs page "${where}" has a docs:if with no docs:endif`);
  return kept.join('\n');
}
