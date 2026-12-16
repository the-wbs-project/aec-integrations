/**
 * My stack's per-tier switch on the SSR Worker (AECI-2474, `docs/MY_STACK_SPEC.md` §1).
 *
 * The API Worker gates every `/api/account/stack` route on its var `MY_STACK_ENABLED`.
 * Before AECI-2474 the web app learned the switch only from that API's `404`. With it
 * off, `/account/stack` still answered 200 with the page's heading, and every signed-in
 * page load asked for the list. The SSR Worker now reads its own copy of the var, set
 * to the same value in every `apps/web/wrangler.jsonc` block. `my-stack-enabled.spec.ts`
 * fails when the two wrangler files disagree.
 *
 *   - The runtime passes it to the render on `AeciRequestContext.myStackEnabled`. The
 *     server render then 404s `/account/stack` and leaves out the `aec-stack-*` hosts.
 *   - On, this file adds `window.__AECI_MY_STACK__ = { enabled: true }` before
 *     `</head>`, so the browser knows without a request. Off, the page carries nothing.
 *
 * Caching note: this runs in `Renderer` like the other bootstrap injections, so the
 * script is stored with the page. The value depends only on the deployment env, never
 * on the visitor. Each Worker version is its own cache namespace (`CACHE_STRATEGY.md`
 * "Deploy behavior"), and changing the var is a deploy, so a cached page never carries
 * the old value. Unlike the other injections it also runs on a 404 page, so a session
 * that starts on the not-found page still knows the switch after client navigation.
 */

import type { MyStackPublicConfig, WebEnv } from './env';

const HEAD_CLOSE = '</head>';

/** My stack is on only when `MY_STACK_ENABLED` is exactly `"true"`, as on the API. */
export function webMyStackEnabled(env: Pick<WebEnv, 'MY_STACK_ENABLED'>): boolean {
  return env.MY_STACK_ENABLED === 'true';
}

/** The value assigned to `window.__AECI_MY_STACK__`, or `null` when the switch is off. */
export function buildMyStackPublicConfig(env: WebEnv): MyStackPublicConfig | null {
  return webMyStackEnabled(env) ? { enabled: true } : null;
}

/** The bootstrap `<script>`, or `null` when the switch is off. */
export function buildMyStackBootstrapScript(env: WebEnv): string | null {
  const cfg = buildMyStackPublicConfig(env);
  if (!cfg) return null;
  return `<script>window.__AECI_MY_STACK__=${JSON.stringify(cfg)};</script>`;
}

/**
 * Splices the bootstrap `<script>` in just before `</head>`. Returns the response
 * untouched when the switch is off, the response is not `text/html`, it is neither a
 * 2xx nor a 404, or the HTML has no `</head>`.
 */
export async function injectMyStackBootstrap(response: Response, env: WebEnv): Promise<Response> {
  const script = buildMyStackBootstrapScript(env);
  if (!script) return response;
  const ok = response.status >= 200 && response.status < 300;
  if (!ok && response.status !== 404) return response;

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('text/html')) return response;

  const html = await response.clone().text();
  const idx = html.indexOf(HEAD_CLOSE);
  if (idx === -1) return response;

  const next = html.slice(0, idx) + script + html.slice(idx);
  const headers = new Headers(response.headers);
  // The body length changed: drop any content-length so the runtime recomputes it.
  headers.delete('content-length');
  return new Response(next, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
