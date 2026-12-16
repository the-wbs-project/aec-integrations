/**
 * `GET /llms.txt` body (AECI-785, `docs/STAGE_2_5_SPEC.md` §7.3).
 *
 * A static file, build-inlined from `src/content/llms.md` like `/methodology`. It is not
 * generated from the catalog: it says what the directory is, points at the Markdown copies
 * (AECI-1433), and links the pages that explain the catalog and the four taxonomy indexes.
 * `sitemap.xml` stays the full page list. No `llms-full.txt`, and no AI-usage policy block.
 *
 * Every sentence about the catalog is taken from `/methodology`, which is the page that
 * states the trust position. Change the two together.
 */
import llmsMd from '../content/llms.md';

const ORIGIN_TOKEN = /\{\{origin\}\}/g;

/** The `llms.txt` body with every link made absolute on `origin`. */
export function buildLlmsTxt(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return llmsMd.replace(ORIGIN_TOKEN, base);
}
