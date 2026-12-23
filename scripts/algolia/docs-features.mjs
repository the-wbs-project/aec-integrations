/*
 * Which help pages a tier's docs search index may hold (AECI-2661).
 *
 * One build serves every tier, but a help page can wait for a feature that is off in some
 * tiers (`docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §4 "A page can wait for a feature"). The site
 * filters those pages per request. The search index is pushed per tier, so the push reads
 * the same switch the site reads: the SSR Worker's var for that tier in
 * `apps/web/wrangler.jsonc`, at the commit being deployed.
 *
 * Kept apart from `push-docs.mjs`, which runs on import, so it can be tested
 * (`scripts/algolia-docs-features.test.mjs`).
 */

/** Each docs feature and the var that switches it. The names match `docs-features.ts`. */
const FEATURE_VARS = { 'my-stack': 'MY_STACK_ENABLED' };

/** JSONC to object: whole-line and block comments, and trailing commas. */
function parseJsonc(text) {
  return JSON.parse(
    text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,(\s*[}\]])/g, '$1'),
  );
}

/**
 * The docs features that are on in `env`. Only the exact string "true" is on, as in the
 * Worker. A tier with no such var throws: guessing could publish a page the tier hides.
 */
export function docsFeaturesFor(env, wranglerJsonc) {
  const vars = parseJsonc(wranglerJsonc).env?.[env]?.vars;
  return Object.entries(FEATURE_VARS).flatMap(([feature, name]) => {
    if (vars?.[name] === undefined) {
      throw new Error(`apps/web/wrangler.jsonc has no ${name} var for env "${env}"`);
    }
    return vars[name] === 'true' ? [feature] : [];
  });
}
