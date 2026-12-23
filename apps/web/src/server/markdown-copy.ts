/**
 * The gateway half of the Markdown copies (AECI-1433, `docs/STAGE_2_5_SPEC.md` §7.3,
 * ADR 0063).
 *
 * Two ways in, one copy:
 *   - `/x.md` — the suffix form. `/index.md` is the home page.
 *   - `/x` with an `Accept` header that prefers `text/markdown` (`prefersMarkdown`).
 *
 * The gateway fetches the HTML page from the cached `Renderer` under the HTML page's own
 * cache key, so a Markdown request is a HIT on the HTML entry. It then converts the HTML
 * (`html-to-markdown.ts`). There is no Markdown cache entry and no Markdown `Cache-Tag`:
 * purging the HTML page is purging its copy.
 *
 * The `Accept` variant shares its URL with the HTML page. AGENTS.md allows only
 * `Vary: Accept-Language`, so the variant is never shared-cacheable: it carries
 * `Cache-Control: private, max-age=0` and a `Content-Location` naming the `.md` URL.
 * The native Workers Cache never sees it, because the gateway, not the cache, picks it.
 */
import { discardResponseBody } from '@aeci/shared/response-drain';

import {
  hasMarkdownTwin,
  markdownTwinPath,
  markdownTwinSourcePath,
  prefersMarkdown,
} from '../app/core/markdown-twin';
import { htmlToMarkdown, type MarkdownCopy } from './html-to-markdown';

export type MarkdownVia = 'suffix' | 'accept';

export type MarkdownRequest = {
  /** The HTML page the copy is made from: same origin, same query. */
  htmlUrl: URL;
  via: MarkdownVia;
};

type LocaleSplit = (pathname: string) => { path: string };

/** The locale prefix of `pathname`, given the stripped path (`''` for the default locale). */
function localePrefixOf(pathname: string, path: string): string {
  return pathname.slice(0, pathname.length - path.length);
}

/**
 * Whether a GET/HEAD request is for a Markdown copy, and of which HTML page. `null`
 * for every other request, including a `.md` path whose page has no copy: that path
 * falls through to the ordinary 404.
 */
export function markdownRequestFor(
  url: URL,
  accept: string | null,
  stripLocale: LocaleSplit,
): MarkdownRequest | null {
  const { path } = stripLocale(url.pathname);
  const prefix = localePrefixOf(url.pathname, path);
  const source = markdownTwinSourcePath(path);
  if (source !== null) {
    const htmlUrl = new URL(url);
    htmlUrl.pathname = `${prefix}${source}` || '/';
    return { htmlUrl, via: 'suffix' };
  }
  if (hasMarkdownTwin(path) && prefersMarkdown(accept)) {
    return { htmlUrl: new URL(url), via: 'accept' };
  }
  return null;
}

/** Headers that could turn the HTML page into a 304 or a 206, which cannot be converted. */
const PARTIAL_RESPONSE_HEADERS = [
  'If-Match',
  'If-Modified-Since',
  'If-None-Match',
  'If-Range',
  'If-Unmodified-Since',
  'Range',
];

/**
 * The request the gateway sends to `Renderer` for the HTML page.
 *
 * `redirect: 'manual'` is load-bearing (AECI-2669). A constructed `Request` defaults to
 * `follow`, unlike the visitor's own. The loopback would then follow a page's 301 itself,
 * under the same `cf.cacheKey` on every hop, so a cached 301 answers every hop until the
 * runtime throws "Too many redirects".
 */
export function htmlRequestFor(request: Request, htmlUrl: URL): Request {
  const headers = new Headers(request.headers);
  headers.set('Accept', 'text/html');
  for (const name of PARTIAL_RESPONSE_HEADERS) headers.delete(name);
  return new Request(htmlUrl, { method: 'GET', headers, redirect: 'manual' });
}

const PLAIN_TEXT = 'text/plain; charset=utf-8';

function statusBody(status: number): string {
  if (status === 404) return 'Not found.\n';
  if (status >= 500) return 'This page could not be loaded. Try again shortly.\n';
  return `${status}\n`;
}

/** The URL a redirect points at, or `null` when the response is not a usable redirect. */
function redirectTarget(response: Response, base: URL): URL | null {
  if (response.status < 300 || response.status >= 400) return null;
  const location = response.headers.get('Location');
  return location ? URL.parse(location, base) : null;
}

/** Read and convert the page. `null` when its body fails part-way through. */
async function convertPage(htmlResponse: Response, origin: string): Promise<MarkdownCopy | null> {
  try {
    return htmlToMarkdown(await htmlResponse.text(), { origin });
  } catch (error) {
    console.error('markdown copy: the HTML page could not be converted', error);
    return null;
  }
}

/**
 * Turn the HTML page's response into the Markdown copy's response. Consumes or
 * releases `htmlResponse`'s body on every path. No response makes it throw: whatever is
 * not a page, a redirect or an error status becomes a plain-text 500 (AECI-2669).
 */
export async function markdownResponseFrom(
  request: Request,
  mdRequest: MarkdownRequest,
  htmlResponse: Response,
  stripLocale: LocaleSplit,
): Promise<Response> {
  const requestUrl = new URL(request.url);
  const isHead = request.method === 'HEAD';
  const headers = new Headers();
  headers.set('X-Content-Type-Options', 'nosniff');
  const robots = htmlResponse.headers.get('X-Robots-Tag');
  if (robots) headers.set('X-Robots-Tag', robots);
  const upstreamCacheControl = htmlResponse.headers.get('Cache-Control') ?? 'private, no-store';
  const cacheControl = mdRequest.via === 'accept' ? 'private, max-age=0' : upstreamCacheControl;

  // A redirect: point the suffix form at the target's copy, when it has one. The `Accept`
  // form keeps the page's own address, because the caller sends the header again there.
  const target = redirectTarget(htmlResponse, requestUrl);
  if (target) {
    discardResponseBody(htmlResponse);
    if (mdRequest.via === 'suffix' && target.origin === requestUrl.origin) {
      const { path } = stripLocale(target.pathname);
      const twin = markdownTwinPath(path);
      if (twin !== null) target.pathname = `${localePrefixOf(target.pathname, path)}${twin}`;
    }
    headers.set(
      'Location',
      target.origin === requestUrl.origin
        ? `${target.pathname}${target.search}`
        : target.toString(),
    );
    headers.set('Cache-Control', cacheControl);
    return new Response(null, { status: htmlResponse.status, headers });
  }

  const contentType = htmlResponse.headers.get('Content-Type') ?? '';
  const isPage = htmlResponse.status === 200 && contentType.startsWith('text/html');
  const copy = isPage ? await convertPage(htmlResponse, requestUrl.origin) : null;
  if (!copy) {
    discardResponseBody(htmlResponse);
    const status = htmlResponse.status >= 400 ? htmlResponse.status : 500;
    headers.set('Content-Type', PLAIN_TEXT);
    headers.set('Cache-Control', status >= 500 ? 'private, no-store' : cacheControl);
    const retryAfter = htmlResponse.headers.get('Retry-After');
    if (retryAfter) headers.set('Retry-After', retryAfter);
    return new Response(isHead ? null : statusBody(status), { status, headers });
  }

  headers.set('Content-Type', 'text/markdown; charset=utf-8');
  headers.set('Cache-Control', cacheControl);
  if (!robots && copy.noindex) headers.set('X-Robots-Tag', 'noindex');
  const canonical = copy.canonical ?? `${mdRequest.htmlUrl.origin}${mdRequest.htmlUrl.pathname}`;
  headers.set('Link', `<${canonical}>; rel="canonical"`);
  if (mdRequest.via === 'accept') {
    const { path } = stripLocale(requestUrl.pathname);
    const twin = markdownTwinPath(path);
    if (twin !== null) {
      headers.set(
        'Content-Location',
        `${localePrefixOf(requestUrl.pathname, path)}${twin}${requestUrl.search}`,
      );
    }
  }
  return new Response(isHead ? null : copy.markdown, { status: 200, headers });
}
