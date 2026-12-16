/**
 * Which public pages have a Markdown copy, and how its URL is formed (AECI-1433,
 * `docs/STAGE_2_5_SPEC.md` §7.3). Plain TypeScript so the SSR gateway (which serves the
 * copy) and `MetaService` (which advertises it with `<link rel="alternate">`) read one rule.
 *
 * The copy of `/x` lives at `/x.md`. The home page's copy is `/index.md`, because `/.md` is
 * not a usable path. Only indexable public page types have a copy. Everything else (the
 * vendor portal, admin, account, auth, search, forms) has none, so its `.md` path falls
 * through to the ordinary 404.
 */
import {
  isAudiencesPath,
  isCategoriesPath,
  isPairPagePath,
  isPhasesPath,
  isProductsIndexPath,
  isTradesPath,
} from './route-cache-key';

const MARKDOWN_SUFFIX = '.md';
const HOME_MARKDOWN_PATH = '/index.md';

const STATIC_PAGES: ReadonlySet<string> = new Set([
  '/',
  '/about',
  '/methodology',
  '/accessibility',
  '/vendor-program',
]);

/** True when the locale-stripped HTML path is a page type with a Markdown copy. */
export function hasMarkdownTwin(path: string): boolean {
  if (path.length > 1 && path.endsWith('/')) return false;
  return (
    STATIC_PAGES.has(path) ||
    path === '/legal' ||
    path.startsWith('/legal/') ||
    path === '/docs' ||
    path.startsWith('/docs/') ||
    isProductsIndexPath(path) ||
    /^\/products\/[^/]+$/.test(path) ||
    isPairPagePath(path) ||
    /^\/vendors\/[^/]+$/.test(path) ||
    isCategoriesPath(path) ||
    isAudiencesPath(path) ||
    isPhasesPath(path) ||
    isTradesPath(path)
  );
}

/** The Markdown copy's path for an HTML path, or `null` when the page has none. */
export function markdownTwinPath(path: string): string | null {
  if (!hasMarkdownTwin(path)) return null;
  return path === '/' ? HOME_MARKDOWN_PATH : `${path}${MARKDOWN_SUFFIX}`;
}

/**
 * The HTML page a `.md` path is the copy of, or `null` when the path is not a Markdown
 * copy. `/index.md` maps to `/`. `/x.md` maps to `/x` only when `/x` has a copy, so
 * `/admin.md` is `null`.
 */
export function markdownTwinSourcePath(path: string): string | null {
  if (path === HOME_MARKDOWN_PATH) return '/';
  if (!path.endsWith(MARKDOWN_SUFFIX)) return null;
  const source = path.slice(0, -MARKDOWN_SUFFIX.length);
  if (source === '' || source === '/') return null;
  return hasMarkdownTwin(source) ? source : null;
}

/**
 * True when an `Accept` header asks for Markdown over HTML: `text/markdown` is listed
 * with a q above zero, and `text/html` is absent or ranked strictly lower. Wildcards
 * (`*\/*`, `text/*`) never select Markdown, so a browser's usual header keeps HTML.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  if (!accept) return false;
  let markdownQ = -1;
  let htmlQ = -1;
  for (const part of accept.split(',')) {
    const [rawType, ...params] = part.split(';');
    const type = rawType.trim().toLowerCase();
    let q = 1;
    for (const param of params) {
      const [name, value] = param.split('=').map((s) => s.trim().toLowerCase());
      if (name === 'q') {
        const parsed = Number(value);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (type === 'text/markdown') markdownQ = Math.max(markdownQ, q);
    if (type === 'text/html') htmlQ = Math.max(htmlQ, q);
  }
  return markdownQ > 0 && markdownQ > htmlQ;
}
